import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkProtectedCommand,
  findProtectedPath,
  inferRisk,
} from "@consent-layer/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  assertNoApproverSecret,
  loadAllManifests,
  loadConfig,
  protectedPathsFor,
  serverEnv,
  serverHeaders,
  watchKillSwitch,
} from "./config.js";
import { KEY_CLIS, cliFile } from "../../core/test/cli-spellings.js";

const dirs: string[] = [];
async function configFile(content: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "consent-config-"));
  dirs.push(dir);
  const file = join(dir, "consent.config.json");
  await writeFile(
    file,
    typeof content === "string" ? content : JSON.stringify(content),
  );
  return file;
}
afterAll(() =>
  Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))),
);

describe("loadConfig", () => {
  it("loads stdio and http servers and resolves paths against the config file", async () => {
    const file = await configFile({
      servers: [
        {
          name: "gmail",
          command: "node",
          args: ["gmail.js"],
          env: { TOKEN: { file: "gmail.token" }, REGION: "eu" },
        },
        { name: "remote-docs", url: "https://mcp.example.com/mcp" },
      ],
      manifests_dir: "./manifests",
      aliases: { "gmail.send_email": "gmail.send" },
    });
    const config = await loadConfig(file);
    const dir = join(file, "..");
    expect(config.dir).toBe(dir);
    expect(config.manifests_dir).toBe(join(dir, "manifests"));
    expect(config.servers).toHaveLength(2);
    expect(config.aliases).toEqual({ "gmail.send_email": "gmail.send" });
  });

  it("defaults args and aliases", async () => {
    const config = await loadConfig(
      await configFile({ servers: [{ name: "fs", command: "fs-server" }] }),
    );
    expect(config.servers[0]).toEqual({
      name: "fs",
      command: "fs-server",
      args: [],
    });
    expect(config.aliases).toEqual({});
    expect(config.manifests_dir).toBeUndefined();
    expect(config.kill_switch).toBe(false);
    expect(config.policies).toEqual([]);
    expect(config.limits).toEqual([]);
  });

  it("loads the kill switch, policies and limits", async () => {
    const config = await loadConfig(
      await configFile({
        servers: [{ name: "gmail", command: "gmail-server" }],
        kill_switch: true,
        policies: [
          {
            id: "no-external-email",
            effect: "deny",
            action: "gmail.send",
            when: [{ param: "to", op: "not_ends_with", value: "@company.com" }],
          },
        ],
        limits: [
          { id: "emails-per-hour", action: "gmail.send", max: 20, per: "hour" },
        ],
      }),
    );
    expect(config.kill_switch).toBe(true);
    expect(config.policies[0]?.id).toBe("no-external-email");
    expect(config.limits[0]?.id).toBe("emails-per-hour");
  });

  it.each([
    [
      "duplicate policy ids",
      {
        policies: [
          { id: "p", effect: "deny", action: "*" },
          { id: "p", effect: "delay", action: "*" },
        ],
      },
    ],
    [
      "duplicate limit ids",
      {
        limits: [
          { id: "l", action: "*", max: 1, per: "hour" },
          { id: "l", action: "*", max: 2, per: "day" },
        ],
      },
    ],
    [
      "an invalid policy",
      { policies: [{ id: "p", effect: "allow", action: "*" }] },
    ],
    ["an invalid limit", { limits: [{ id: "l", action: "*", max: 1 }] }],
    ["a non-boolean kill switch", { kill_switch: "yes" }],
  ])("rejects %s", async (_name, extra) => {
    const file = await configFile({
      servers: [{ name: "a", command: "x" }],
      ...extra,
    });
    await expect(loadConfig(file)).rejects.toThrow(/^Invalid /);
  });

  it.each([
    ["no servers", { servers: [] }],
    [
      "both command and url",
      { servers: [{ name: "a", command: "x", url: "https://a.b" }] },
    ],
    ["neither command nor url", { servers: [{ name: "a" }] }],
    ["an uppercase name", { servers: [{ name: "Gmail", command: "x" }] }],
    [
      "an underscore in the name",
      { servers: [{ name: "g_mail", command: "x" }] },
    ],
    [
      "duplicate names",
      {
        servers: [
          { name: "a", command: "x" },
          { name: "a", command: "y" },
        ],
      },
    ],
    ["a non-http url", { servers: [{ name: "a", url: "file:///etc/passwd" }] }],
    [
      "an unknown field",
      { servers: [{ name: "a", command: "x" }], sevrers: [] },
    ],
    [
      "a non-string env value",
      { servers: [{ name: "a", command: "x", env: { N: 1 } }] },
    ],
  ])("rejects %s", async (_name, content) => {
    await expect(loadConfig(await configFile(content))).rejects.toThrow(
      /^Invalid /,
    );
  });

  it("does not echo env values in errors", async () => {
    const file = await configFile({
      servers: [
        { name: "a", command: "x", env: { TOKEN: "sk-do-not-print" }, oops: 1 },
      ],
    });
    const error = (await loadConfig(file).catch((e: unknown) => e)) as Error;
    expect(error.message).not.toContain("sk-do-not-print");
  });

  it("reports unreadable or malformed files", async () => {
    await expect(
      loadConfig(join(tmpdir(), "consent-missing.json")),
    ).rejects.toThrow(/^Cannot read .*ENOENT/);
    await expect(loadConfig(await configFile("{ nope"))).rejects.toThrow(
      /^Cannot read /,
    );
  });

  it.runIf(process.platform === "linux")(
    "reports one that says it is empty and never ends, and one that never answers",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "consent-endless-"));
      dirs.push(dir);
      const file = join(dir, "consent.config.json");
      symlinkSync("/proc/self/pagemap", file);
      await expect(loadConfig(file)).rejects.toThrow(/^Cannot read /);
      const pipe = join(dir, "pipe.json");
      execFileSync("mkfifo", [pipe]);
      await expect(loadConfig(pipe)).rejects.toThrow(/not a regular file/);
    },
  );
});

describe("loadConfig: no secret as text in consent.config.json", () => {
  const withSecret = {
    servers: [
      {
        name: "github",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: {
          GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_abcdefghijklmnopqrstuvwxyz0123",
        },
      },
    ],
  };

  it("refuses to load one, naming where it is, never what", async () => {
    const error = (await loadConfig(await configFile(withSecret), {}).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toContain(
      "holds what looks like a secret at servers[0].env.GITHUB_PERSONAL_ACCESS_TOKEN (values not shown)",
    );
    expect(error.message).toContain('{ "file": "github.token" }');
    expect(error.message).not.toContain("ghp_");
  });

  it("loads it with CONSENT_DEV_SECRETS_IN_ENV=1, with a warning to log loudly", async () => {
    const config = await loadConfig(await configFile(withSecret), {
      CONSENT_DEV_SECRETS_IN_ENV: "1",
    });
    expect(config.secret_warning).toContain("for development only");
    expect(config.secret_warning).not.toContain("ghp_");
  });

  const remote = async (server: object) =>
    loadConfig(
      await configFile({
        servers: [{ name: "r", url: "https://mcp.example/mcp", ...server }],
      }),
      {},
    );

  it("takes a remote server's token in a header, from a file only", async () => {
    const headers = {
      Authorization: { file: "r.token", prefix: "Bearer " },
      "X-Region": "eu",
    };
    expect((await remote({ headers })).servers[0]).toMatchObject({ headers });
    for (const value of ["Bearer abc123", "ghp_abcdefghijklmnopqrstuvwxyz0123"])
      await expect(
        remote({ headers: { Authorization: value } }),
      ).rejects.toThrow(/a secret at servers\[0\]\.headers\.Authorization/);
    await expect(
      remote({ headers: { "X-Region": "ghp_abcdefghijklmnopqrstuvwxyz0123" } }),
    ).rejects.toThrow(/servers\[0\]\.headers\.X-Region/);
    await expect(
      remote({ url: "https://mcp.example/mcp?token=abc123" }),
    ).rejects.toThrow(/A remote \(url\) server takes it in a header/);
    await expect(remote({ env: { T: { file: "r.token" } } })).rejects.toThrow(
      /takes only "name", "url", "headers" and "timeout_sec"/,
    );
  });

  it("sends a token over https only, or to this computer", async () => {
    const headers = { Authorization: { file: "r.token" } };
    for (const url of ["http://mcp.example/mcp", "http://127.0.0.1.example/"])
      await expect(remote({ url, headers })).rejects.toThrow(/only over https/);
    for (const url of ["http://127.0.0.1:9/mcp", "http://localhost:9/mcp"])
      expect((await remote({ url, headers })).servers).toHaveLength(1);
    expect((await remote({ url: "http://mcp.example/mcp" })).servers).toHaveLength(1); // prettier-ignore
  });

  it.each([
    [{ Host: "x" }],
    [{ "Mcp-Session-Id": "x" }],
    [{ "Content-Type": "x" }],
    [{ "a b": "x" }],
    [{ "X-A": "x\r\nY: z" }],
    [{ Cookie: { file: "r.token", prefix: "a=secret; " } }],
    [
      {
        Authorization: {
          file: "r.token",
          prefix: "ghp_abcdefghijklmnopqrstuvwxyz ",
        },
      },
    ],
  ])("refuses the header %j", async (headers) => {
    await expect(remote({ headers })).rejects.toThrow(/^Invalid /);
  });

  it("refuses a file name that is a path", async () => {
    for (const file of ["../x.token", "/etc/passwd", ".hidden", "a/b"])
      await expect(
        loadConfig(
          await configFile({
            servers: [{ name: "s", command: "x", env: { T: { file } } }],
          }),
        ),
      ).rejects.toThrow(/^Invalid /);
  });
});

describe("serverEnv: credential files from the key directory", () => {
  const home = mkdtempSync(join(tmpdir(), "consent-home-"));
  const keys = join(home, ".config", "consent-layer");
  const tools = join(keys, "tools");
  mkdirSync(tools, { recursive: true });
  writeFileSync(join(tools, "github.token"), "ghp_secret\n", { mode: 0o600 });
  writeFileSync(join(tools, "open.token"), "x", { mode: 0o644 });
  const server = (env: Record<string, string | { file: string }>) => ({
    name: "github",
    command: "npx",
    args: [],
    env,
  });

  it("reads a { file } value, trimmed, and passes text through", () => {
    expect(
      serverEnv(
        server({ GITHUB_TOKEN: { file: "github.token" }, MODE: "ro" }),
        {},
        home,
      ),
    ).toEqual({ GITHUB_TOKEN: "ghp_secret", MODE: "ro" });
  });

  it("refuses a missing file or one others can read, without its content", () => {
    expect(() =>
      serverEnv(server({ T: { file: "nope.token" } }), {}, home),
    ).toThrow(/server "github" env T: cannot read/);
    expect(() =>
      serverEnv(server({ T: { file: "open.token" } }), {}, home),
    ).toThrow(/readable by other users; run chmod 600/);
  });

  it("never hands a server one of Consent Layer's own files, by name, moved or linked", async () => {
    await expect(
      loadConfig(
        await configFile({
          servers: [
            { name: "s", command: "x", env: { T: { file: "Approver.key" } } },
          ],
        }),
      ),
    ).rejects.toThrow(/one of Consent Layer's own keys or credentials/);
    writeFileSync(join(tools, "moved.key"), "k\n", { mode: 0o600 });
    symlinkSync(join(tools, "moved.key"), join(tools, "link.token"));
    for (const file of ["moved.key", "link.token"])
      expect(() =>
        serverEnv(
          server({ T: { file } }),
          { CONSENT_APPROVER_SECRET_FILE: join(tools, "moved.key") },
          home,
        ),
      ).toThrow(/one of Consent Layer's own keys or credentials/);
  });

  it("never hands one a file from beside the keys, and says how to move a token", () => {
    writeFileSync(join(keys, "backup1"), "a copy of a key", { mode: 0o600 });
    expect(() => serverEnv(server({ T: { file: "backup1" } }), {}, home)).toThrow(
      "backup1 has to be in " + tools + " now. Move it: mkdir -p -m 700 ",
    ); // prettier-ignore
    const other = mkdtempSync(join(tmpdir(), "consent-home-"));
    dirs.push(other);
    const own = join(other, "consent-layer");
    mkdirSync(own);
    writeFileSync(join(own, "backup1"), "a copy of a key", { mode: 0o600 });
    symlinkSync(own, join(own, "tools"));
    expect(
      () =>
      serverEnv(server({ T: { file: "backup1" } }), { XDG_CONFIG_HOME: other }, home), // prettier-ignore
    ).toThrow(/is a link/);
  });

  it("reads a header's token the same way, on one line", () => {
    writeFileSync(join(tools, "two.token"), "a\nb", { mode: 0o600 });
    const headers = (file: string) =>
      serverHeaders(
        {
          name: "r",
          url: "https://x.example",
          headers: { Authorization: { file, prefix: "Bearer " }, "X-A": "b" },
        },
        {},
        home,
      );
    expect(headers("github.token")).toEqual({
      Authorization: "Bearer ghp_secret",
      "X-A": "b",
    });
    expect(() => headers("two.token")).toThrow(
      'server "r" header Authorization: two.token is not a token on one line',
    );
    expect(() => headers("open.token")).toThrow(/run chmod 600/);
  });

  it("follows XDG_CONFIG_HOME, like the keys", () => {
    expect(
      serverEnv(
        server({ T: { file: "github.token" } }),
        { XDG_CONFIG_HOME: join(home, ".config") },
        "/nowhere",
      ),
    ).toEqual({ T: "ghp_secret" });
  });
});

describe("loadAllManifests", () => {
  it("loads the bundled filesystem and GitHub manifests", async () => {
    const { manifests } = await loadAllManifests();
    expect(manifests.get("filesystem.read_text_file")?.risk).toBe(0);
    expect(manifests.get("filesystem.directory_tree")?.risk).toBe(0);
    expect(manifests.get("filesystem.write_file")?.risk).toBe(2);
    // Written content is never previewed, logged or audited: only its size and sha256 (core
    // redactParams); the approval view shows it decrypted from the held params, redacted.
    for (const action of [
      "filesystem.write_file",
      "filesystem.edit_file",
      "github.create_or_update_file",
    ])
      expect(manifests.get(action)?.params_preview ?? []).not.toContain(
        "content",
      );
    expect(manifests.get("filesystem.edit_file")?.params_preview).not.toContain(
      "edits",
    );
    expect(manifests.get("github.merge_pull_request")).toMatchObject({
      risk: 3,
      affects: ["data", "access"],
    });
    for (const [action, manifest] of manifests) {
      if (manifest.risk === 0) expect(manifest.external, action).toBe(false);
      if (/send_(message|email)$|_repository$/.test(action))
        expect(manifest.external, action).toBe(true);
      expect(manifest.action).toBe(action);
    }
  });

  it("covers Gmail and Slack: reads run, messages ask, filters and deletes are risk 3", async () => {
    const { manifests } = await loadAllManifests();
    const risks = (names: string[]) =>
      names.map((name) => manifests.get(name)?.risk);
    expect(
      risks([
        "gmail.search_threads",
        "gmail.read_email",
        "slack.slack_get_channel_history",
        "slack.slack_search_public",
      ]),
    ).toEqual([0, 0, 0, 0]);
    expect(
      risks([
        "gmail.send_message",
        "gmail.send_email",
        "gmail.create_draft",
        "slack.slack_post_message",
        "slack.slack_schedule_message",
      ]),
    ).toEqual([2, 2, 2, 2, 2]);
    // A filter can forward every later email to someone else.
    expect(
      risks([
        "gmail.create_filter",
        "gmail.delete_email",
        "filesystem.delete_file",
      ]),
    ).toEqual([3, 3, 3]);
    // A draft's id says nothing about who gets it, so it must at least be shown.
    expect(manifests.get("gmail.send_message")?.params_preview).toContain(
      "draftId",
    );
  });

  // A server gets these manifests by its name in the config alone, so none may call a tool
  // harmless that its name does not.
  it("is never below the risk that the tool's name gives, but for the ones listed here", async () => {
    const lower: string[] = [];
    const { manifests } = await loadAllManifests();
    for (const [action, { risk, params_preview }] of manifests) {
      const [server = "", tool = ""] = action.split(".");
      if (risk < inferRisk(tool.replace(`${server}_`, ""))) lower.push(action);
      // Text that a tool sends or writes is never in a preview.
      for (const name of ["body", "htmlBody", "text", "message", "content"])
        if (server !== "github" || name !== "message")
          expect(params_preview ?? [], action).not.toContain(name);
    }
    expect(lower.sort()).toEqual([
      "filesystem.create_directory",
      "filesystem.directory_tree",
      // Their names start with a noun. GitHub marks each as read-only.
      "github.actions_get",
      "github.actions_list",
      "github.custom_properties_read",
      "github.github_support_docs_search",
      "github.issue_read",
      "github.projects_get",
      "github.projects_list",
      "github.pull_request_read",
      "github.repository_ruleset_read",
    ]);
  });

  it("lets the user's manifests override a bundled one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "consent-user-manifests-"));
    dirs.push(dir);
    const { manifests: defaults } = await loadAllManifests();
    const merge = defaults.get("github.merge_pull_request");
    await writeFile(
      join(dir, "github.json"),
      JSON.stringify([{ ...merge, risk: 2 }]),
    );
    const { manifests, bundled } = await loadAllManifests(dir);
    expect(manifests.get("github.merge_pull_request")?.risk).toBe(2);
    expect(bundled.has("github.merge_pull_request")).toBe(false);
    expect(bundled.size).toBe(defaults.size - 1);
    expect(manifests.size).toBe(defaults.size);
  });
});

describe("watchKillSwitch", () => {
  const POLL_MS = 20;

  async function watched(initial: Record<string, unknown>) {
    const file = await configFile(initial);
    const config = await loadConfig(file);
    const states: boolean[] = [];
    const events: { event: string; [key: string]: unknown }[] = [];
    const rules: unknown[] = [];
    const stop = watchKillSwitch(
      file,
      config,
      (on) => states.push(on),
      (e) => events.push(e),
      POLL_MS,
      (set) => rules.push(set),
    );
    // Let the poller take its first stat before the file changes.
    await new Promise((r) => setTimeout(r, POLL_MS * 3));
    // Renamed into place: the poller must not read a file that is only half written.
    const write = async (content: unknown) => {
      await writeFile(
        `${file}.new`,
        typeof content === "string" ? content : JSON.stringify(content),
      );
      await rename(`${file}.new`, file);
    };
    return { file, states, events, rules, stop, write };
  }
  const base = { servers: [{ name: "a", command: "x" }] };

  it("turns the kill switch on and off live and logs each change", async () => {
    const w = await watched(base);
    try {
      await w.write({ ...base, kill_switch: true });
      await vi.waitFor(() => expect(w.states).toEqual([true]));
      await w.write({ ...base, kill_switch: false, policies: [] });
      await vi.waitFor(() => expect(w.states).toEqual([true, false]));
      expect(w.events.filter((e) => e.event === "kill_switch_changed")).toEqual(
        [
          { event: "kill_switch_changed", kill_switch: true, source: "config" },
          {
            event: "kill_switch_changed",
            kill_switch: false,
            source: "config",
          },
        ],
      );
    } finally {
      w.stop();
    }
  });

  it("forces the kill switch on while the file is invalid, then follows it again", async () => {
    const w = await watched(base);
    try {
      await w.write('{ "servers": [ broken json with TOKEN sk-do-not-print');
      await vi.waitFor(() => expect(w.states).toEqual([true]));
      const invalid = w.events.find((e) => e.event === "config_invalid");
      expect(invalid).toMatchObject({ level: "error" });
      expect(JSON.stringify(w.events)).not.toContain("sk-do-not-print");

      await w.write({
        ...base,
        servers: [{ name: "a", command: "x", oops: 1 }],
      });
      await new Promise((r) => setTimeout(r, POLL_MS * 5));
      expect(w.events.filter((e) => e.event === "config_invalid")).toHaveLength(
        1,
      );

      await w.write({ ...base, kill_switch: false });
      await vi.waitFor(() => expect(w.states).toEqual([true, false]));
      expect(w.events.some((e) => e.event === "config_valid_again")).toBe(true);
    } finally {
      w.stop();
    }
  });

  it("forces the kill switch on when a secret is written into the running config", async () => {
    const w = await watched(base);
    try {
      await w.write({
        ...base,
        servers: [
          {
            name: "a",
            command: "x",
            env: { API_TOKEN: "sk-live-do-not-print" },
          },
        ],
      });
      await vi.waitFor(() => expect(w.states).toEqual([true]));
      const invalid = w.events.find((e) => e.event === "config_invalid");
      expect(JSON.stringify(invalid)).toContain("servers[0].env.API_TOKEN");
      expect(JSON.stringify(w.events)).not.toContain("do-not-print");
    } finally {
      w.stop();
    }
  });

  it("forces the kill switch on when the file is deleted", async () => {
    const w = await watched(base);
    try {
      await rm(w.file);
      await vi.waitFor(() => expect(w.states).toEqual([true]));
      expect(w.events.find((e) => e.event === "config_invalid")).toBeDefined();
    } finally {
      w.stop();
    }
  });

  it("hands policy and limit changes on live (to upload as a revision)", async () => {
    const w = await watched(base);
    try {
      const limits = [{ id: "l", action: "*", max: 1, per: "hour" }];
      await w.write({ ...base, limits });
      await vi.waitFor(() =>
        expect(w.rules).toEqual([{ policies: [], limits }]),
      );
      expect(w.events.some((e) => e.event === "config_change_ignored")).toBe(
        false,
      );
    } finally {
      w.stop();
    }
  });

  it("logs other changes as needing a restart and leaves the kill switch alone", async () => {
    const w = await watched(base);
    try {
      await w.write({ ...base, provenance: { taint_calls: 3 } });
      await vi.waitFor(() =>
        expect(w.events.some((e) => e.event === "config_change_ignored")).toBe(
          true,
        ),
      );
      expect(w.states).toEqual([]);
    } finally {
      w.stop();
    }
  });
});

describe("my_domains", () => {
  const base = { servers: [{ name: "a", command: "x" }] };
  it("takes plain lowercase domains, and is empty by default", async () => {
    const load = async (over: object) =>
      (await loadConfig(await configFile({ ...base, ...over }))).my_domains;
    expect(await load({})).toEqual([]);
    expect(await load({ my_domains: ["my-company.co.uk"] })).toEqual([
      "my-company.co.uk",
    ]);
  });
  it.each(["@mycompany.com", "*.mycompany.com", "com", "My.com", "a..com", ""])(
    "refuses %j",
    async (domain) => {
      await expect(
        loadConfig(await configFile({ ...base, my_domains: [domain] })),
      ).rejects.toThrow("my_domains");
    },
  );
});

describe("provenance config", () => {
  it("loads taint_calls and defaults to an empty object", async () => {
    const base = { servers: [{ name: "a", command: "x" }] };
    expect((await loadConfig(await configFile(base))).provenance).toEqual({});
    const config = await loadConfig(
      await configFile({ ...base, provenance: { taint_calls: 3 } }),
    );
    expect(config.provenance).toEqual({ taint_calls: 3 });
  });

  it.each([
    ["a negative taint_calls", { taint_calls: -1 }],
    ["a fractional taint_calls", { taint_calls: 1.5 }],
    ["an unknown field", { taint_cals: 3 }],
  ])("rejects %s", async (_name, provenance) => {
    const file = await configFile({
      servers: [{ name: "a", command: "x" }],
      provenance,
    });
    await expect(loadConfig(file)).rejects.toThrow(/^Invalid /);
  });
});

describe("approver secret and protected paths", () => {
  it("refuses to start with the approver secret in the gateway's environment", () => {
    expect(() =>
      assertNoApproverSecret({ CONSENT_APPROVER_SECRET: "x" }),
    ).toThrow("CONSENT_APPROVER_SECRET is set in the gateway's environment");
    expect(() =>
      assertNoApproverSecret({ CONSENT_APPROVER_SECRET: "" }),
    ).toThrow();
    expect(() => assertNoApproverSecret({})).not.toThrow();
  });

  it("protects the config file, state dir, manifests dir and the approver key path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "consent-protect-"));
    const file = join(dir, "consent.config.json");
    await writeFile(
      file,
      JSON.stringify({
        servers: [{ name: "fs", command: "node" }],
        manifests_dir: "./manifests",
      }),
    );
    const config = await loadConfig(file);
    const spec = protectedPathsFor(config, file, {}, "/home/u");
    expect(spec.base_dir).toBe(dir);
    const protectedFiles = [
      "/home/u/.claude/settings.json",
      "/home/u/.claude/settings.local.json",
      join(dir, ".claude/settings.json"),
      join(dir, ".claude/settings.local.json"),
      "/home/u/Library/Application Support/Claude/claude_desktop_config.json",
      "/home/u/.cursor/mcp.json",
      join(dir, ".cursor/mcp.json"),
      "/home/u/.config/Claude/claude_desktop_config.json",
      join(import.meta.dirname, "../dist"),
      join(import.meta.dirname, "../../core/dist"),
    ];
    expect(spec.paths.map((p) => p.path)).toEqual([
      "/home/u/.config/consent-layer",
      file,
      join(dir, ".consent-layer"),
      "/home/u/.config/consent-layer/approver.key",
      "/home/u/.config/consent-layer/approver.pub",
      "/home/u/.config/consent-layer/service.key",
      "/home/u/.config/consent-layer/audit.key",
      "/home/u/.config/consent-layer/audit-checkpoints.log",
      "/home/u/.config/consent-layer/session.key",
      "/home/u/.config/consent-layer/forwarder.key",
      "/home/u/.config/consent-layer/vapid.key",
      "/home/u/.config/consent-layer/database.url",
      "/home/u/.config/consent-layer/migration-database.url",
      "/home/u/.config/consent-layer/redis.password",
      "/home/u/.config/consent-layer/data.key",
      "/home/u/.config/consent-layer/postgres.password",
      "/home/u/.config/consent-layer/postgres-app.password",
      join(dir, "manifests"),
      ...protectedFiles,
    ]);
    // Keys and credentials are secret: a directory that holds one may not even be read.
    expect(spec.paths.filter((p) => !p.secret).map((p) => p.path)).toEqual([
      file,
      join(dir, ".consent-layer"),
      join(dir, "manifests"),
      ...protectedFiles,
    ]);
    // The CLIs' entry files, where this checkout builds them (rule 1c resolves tokens against them).
    // setup.js is consent-setup.js's old name: a build leaves the old file in dist.
    expect(spec.cli_files).toEqual(
      [...KEY_CLIS.slice(0, -1), "setup", "consent-layer"].map((name) =>
        fileURLToPath(new URL(`../../../${cliFile(name)}`, import.meta.url)),
      ),
    );
    const custom = protectedPathsFor(config, file, {
      APPDATA: "/roaming",
      CONSENT_APPROVER_SECRET_FILE: "/usr/k/a.key",
      CONSENT_APPROVER_PUBLIC_KEY_FILE: "/usr/k/a.pub",
      CONSENT_DATABASE_URL_FILE: "/usr/k/db.url",
    });
    expect(custom.paths.map((p) => p.path)).toContain("/usr/k/a.key");
    // Whoever swaps it can approve: no way in gets past the rule as the gateway sets it up. The
    // first two are the PR 1 reviewer's.
    const setup = spec.cli_files!.find((f) => f.endsWith("consent-setup.js"))!;
    for (const command of [
      `env -i PATH="$PATH" HOME=$H CONSENT_APPROVER_SECRET_FILE=$H/e.key node ${setup} --rotate approver.pub </dev/null`,
      "D=~/.config/consent; cp x $D-layer/approver.pub",
      `CONSENT_APPROVER_SECRET_FILE=/tmp/mine.key node ${setup} --rotate approver.pub`,
      "find ~ -name approver.pub -exec cp /tmp/mine.pub {} \\;",
      `node "${setup.replace("consent-setup", "setup")}"`,
      // The PR 2 reviewer's: a database login of its own from the migration step, on the host.
      `CONSENT_CONTAINER=1 CONSENT_DATABASE_URL_FILE=/tmp/mine.url unshare -rm sh -c 'mount --bind /tmp/hosts /etc/hosts && exec node ${setup.replace("consent-setup", "consent-migrate")}'`,
    ])
      expect(
        checkProtectedCommand("shell.exec", { command }, spec).hit?.param,
        command,
      ).toBe("command");
    // The backups that `up` makes hold everything that waited, and who approved what.
    const dump = "backups/2026-12-23T10-00-00Z/database.dump";
    for (const path of ["backups", dump])
      expect(
        findProtectedPath({ path: `/home/u/.config/consent-layer/${path}` }, spec, 0), // prettier-ignore
      ).toMatchObject({ param: "path" });
    // Swapping it would let another key approve.
    expect(custom.paths.map((p) => p.path)).toContain("/usr/k/a.pub");
    expect(custom.paths.map((p) => p.path)).toContain(
      "/roaming/Claude/claude_desktop_config.json",
    );
    expect(custom.paths).toContainEqual({
      path: "/usr/k/db.url",
      label: "the database URL file",
      secret: true,
    });
    await rm(dir, { recursive: true, force: true });
  });
});
