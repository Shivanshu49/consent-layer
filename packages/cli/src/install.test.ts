import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CREDENTIAL_FILES,
  keyDirectory,
  PromptAborted,
} from "@consent-layer/core";
import {
  loadConfig,
  mcpClientFiles,
  protectedPathsFor,
  serverEnv,
  serverHeaders,
} from "@consent-layer/gateway";
import { z } from "zod";
import { provenResponse } from "../../core/test/proves.js";
import { runInstaller, type Terminal } from "./install.js";

let home: string;
let cwd: string;
let keys: string;
let cursor: string;
let claude: string;
let project: string;
let assets: string;
let env: NodeJS.ProcessEnv;
let output: string[];
const original =
  '{\r\n "theme": "dark", "mcpServers":{"notes":{"command":"notes","env":{"AUTH_TOKEN":"private test value"}}}\r\n}';
const file = (path: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, body, { mode: 0o600 });
};
const service = randomBytes(32);
const fetchApi = vi.fn((url: string, init?: RequestInit) =>
  Promise.resolve(
    provenResponse(service, url, init, {
      confirmed_revision: null,
      pending_revisions: [],
      limits: [],
      policies: [{ id: "stop", effect: "deny", action: "notes.delete" }],
    }),
  ),
);
const read = (path: string) => readFileSync(path, "utf8");
const entry = (path: string, name = "consent-layer") => {
  const json = z
    .object({
      mcpServers: z.record(
        z.string(),
        z.object({
          command: z.string(),
          args: z.array(z.string()),
          env: z.record(z.string(), z.string()).optional(),
        }),
      ),
    })
    .parse(JSON.parse(read(path)));
  expect(Object.keys(json.mcpServers)).toEqual([name]);
  return json.mcpServers[name]!;
};
function run(command = "init", overrides: Partial<Terminal> = {}) {
  return runInstaller([command], {
    home,
    cwd,
    env,
    assets,
    interactive: true,
    print: (line) => output.push(line),
    ask: () => Promise.resolve(command === "init" ? "install" : command),
    ...overrides,
  });
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "consent-cli-"));
  cwd = join(home, "work");
  assets = join(home, "runtime");
  env = {};
  keys = keyDirectory(env, home);
  file(join(keys, "service.key"), service.toString("base64"));
  file(join(assets, "gateway.mjs"), "gateway");
  file(join(assets, "protected-checks.mjs"), "checks");
  file(join(assets, "manifests", "test.json"), "{}");
  [claude, cursor, project] = mcpClientFiles(env, home, cwd).map(
    (f) => f.path,
  ) as [string, string, string];
  output = [];
  vi.stubGlobal("fetch", fetchApi);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  rmSync(home, { recursive: true, force: true });
});

it("explains a key directory that is a file", async () => {
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", undefined);
  rmSync(keys, { recursive: true });
  writeFileSync(keys, "");
  file(cursor, original);
  expect(await run()).toBe(1);
  vi.unstubAllEnvs();
  expect(output.join("\n")).toContain("Use a private key directory");
});

it("shows a redacted diff before creating any file and accepts only install", async () => {
  file(cursor, original);
  const ask = vi.fn(() => {
    expect(read(cursor)).toBe(original);
    expect(readdirSync(keys)).toEqual(["service.key"]);
    return Promise.resolve("yes");
  });
  expect(await run("init", { ask })).toBe(1);
  expect(ask).toHaveBeenCalledOnce();
  const preview = output.join("\n");
  expect(preview).toContain(cursor);
  expect(preview).toContain("- mcpServers.notes");
  expect(preview).toContain("+ mcpServers.consent-layer");
  expect(preview).toContain("gateway.mjs");
  expect(preview).not.toContain("private test value");
  expect(read(cursor)).toBe(original);
  expect(readdirSync(keys)).toEqual(["service.key"]);
});

it("installs isolated gateways, keeps settings, copies rules and moves credentials into private files", async () => {
  file(cursor, original);
  file(
    claude,
    '{"mcpServers":{"files":{"command":"node","args":["server.js"]}}}',
  );
  file(project, '{"mcpServers":{"docs":{"url":"https://docs.example/mcp"}}}');
  env.CONSENT_API_URL = "http://127.0.0.1:4040";
  env.CONSENT_WEB_ORIGINS = "https://machine.example";
  expect(await run()).toBe(0);
  expect(fetchApi).toHaveBeenCalledWith(
    "http://127.0.0.1:4040/policies/effective",
    expect.objectContaining({ method: "GET", redirect: "manual" }),
  );
  expect(output).toContain("Open https://machine.example");
  expect(JSON.parse(read(cursor))).toMatchObject({ theme: "dark" });
  expect(read(cursor)).not.toContain("private test value");
  for (const [path, name, dir] of [
    [cursor, "notes", home],
    [claude, "files", home],
    [project, "docs", cwd],
  ] as const) {
    const launch = entry(
      path,
      dir === cwd ? "consent-layer-project" : "consent-layer",
    );
    expect(launch.command).toBe(process.execPath);
    const [gateway, flag, config, cwdFlag, work] = launch.args;
    expect([flag, cwdFlag, work]).toEqual(["--config", "--cwd", dir]);
    expect(read(gateway!)).toBe("gateway");
    expect(read(join(dirname(gateway!), "protected-checks.mjs"))).toBe(
      "checks",
    );
    expect(read(join(dirname(config!), "manifests/test.json"))).toBe("{}");
    expect(read(config!)).not.toContain("private test value");
    const parsed = await loadConfig(config!, env);
    expect(parsed.servers.map((s) => s.name)).toEqual([name]);
    expect(parsed.api_url).toBe(env.CONSENT_API_URL);
    expect(parsed.policies[0]?.id).toBe("stop");
    if (name === "notes")
      expect(serverEnv(parsed.servers[0]!, env, home)).toEqual({
        AUTH_TOKEN: "private test value",
      });
    expect(read(join(dirname(config!), "original"))).toContain(name);
    if (process.platform !== "win32") {
      expect(lstatSync(dirname(config!)).mode & 0o777).toBe(0o700);
      expect(lstatSync(join(dirname(config!), "original")).mode & 0o777).toBe(
        0o600,
      );
    }
  }
});

it("moves a remote server's token into a private file, and passes it on", async () => {
  file(
    cursor,
    '{"mcpServers":{"notes":{"url":"https://notes.example/mcp","headers":{"Authorization":"Bearer private-test-value","Cookie":"a=private-test-value; b=2","X-Empty":""}}}}',
  );
  expect(await run()).toBe(0);
  const config = entry(cursor, "consent-layer").args[2]!;
  expect(read(cursor) + read(config)).not.toContain("private-test-value");
  const [server] = (await loadConfig(config, env)).servers;
  expect(serverHeaders(server!, env, home)).toEqual({
    Authorization: "Bearer private-test-value",
    Cookie: "a=private-test-value; b=2",
    "X-Empty": "",
  });
  expect(readdirSync(join(keys, "tools"))).toHaveLength(2);
  if (process.platform !== "win32")
    expect(lstatSync(join(keys, "tools")).mode & 0o777).toBe(0o700);
});

it("repeats safely and restores bytes and mode without the API or the package assets", async () => {
  file(cursor, original);
  chmodSync(cursor, 0o640);
  expect(await run()).toBe(0);
  const installed = read(cursor);
  const ask = vi.fn(() => Promise.resolve("uninstall"));
  expect(await run("init", { ask })).toBe(0);
  expect(ask).not.toHaveBeenCalled();
  expect(read(cursor)).toBe(installed);
  fetchApi.mockClear();
  expect(await run("uninstall", { ask: () => Promise.resolve("no") })).toBe(1);
  expect(read(cursor)).toBe(installed);
  expect(await run("uninstall", { assets: "/absent", ask })).toBe(0);
  expect(ask).toHaveBeenCalledOnce();
  expect(fetchApi).not.toHaveBeenCalled();
  expect(read(cursor)).toBe(original);
  if (process.platform !== "win32")
    expect(lstatSync(cursor).mode & 0o777).toBe(0o640);
  expect(await run("uninstall", { ask })).toBe(0);
  expect(ask).toHaveBeenCalledOnce();
  expect(await run()).toBe(0);
});

it("finds Claude Desktop on Linux, and says how to confirm the new gateway", async () => {
  const linux = join(home, ".config/Claude/claude_desktop_config.json");
  file(linux, original);
  expect(await run()).toBe(0);
  expect(read(linux)).toContain("gateway.mjs");
  const text = output.join("\n");
  expect(text).toContain(`Claude Desktop  ${linux}`);
  expect(text).toMatch(/After its first call, review .*gateways.*revisions/);
});

it("does nothing for missing and empty client settings", async () => {
  file(cursor, '{"theme":"dark"}');
  file(claude, '{"mcpServers":{}}');
  const ask = vi.fn(() => Promise.resolve("install"));
  expect(await run("init", { ask })).toBe(0);
  expect(ask).not.toHaveBeenCalled();
  expect(fetchApi).not.toHaveBeenCalled();
  expect(existsSync(project)).toBe(false);
  expect(readdirSync(keys)).toEqual(["service.key"]);
});

it.each(["init", "uninstall"])(
  "refuses %s without a terminal",
  async (command) => {
    file(cursor, original);
    expect(await run(command, { interactive: false })).toBe(1);
    expect(read(cursor)).toBe(original);
    expect(fetchApi).not.toHaveBeenCalled();
  },
);

it.each([
  '{"mcpServers": "private test value"',
  '{"mcpServers":{"notes":{"command":"notes","args":["--token","private test value"]}}}',
  '{"mcpServers":{"notes":{"url":"http://example.org","headers":{"authorization":"private test value"}}}}',
  '{"mcpServers":{"notes":{"url":"https://example.org","headers":{"authorization":"Bearer ${env:TOKEN}"}}}}',
  '{"mcpServers":{"notes":{"url":"https://example.org","headers":{"mcp-session-id":"x"}}}}',
  '{"mcpServers":{"notes":{"command":"notes","env":{"TOKEN":{"file":"any"}}}}}',
  '{"mcpServers":{"notes":{"command":"notes","args":["${workspaceFolder}"]}}}',
  '{"mcpServers":{"consent-layer":{"command":"other"}}}',
])(
  "rejects bad or unsupported settings before changing any client (%#)",
  async (bad) => {
    file(claude, original);
    file(cursor, bad);
    expect(await run()).toBe(1);
    expect(read(claude)).toBe(original);
    expect(read(cursor)).toBe(bad);
    expect(output.join("\n")).not.toContain("private test value");
    expect(readdirSync(keys)).toEqual(["service.key"]);
  },
);

it("refuses symbolic links", async () => {
  file(cursor, original);
  mkdirSync(dirname(project), { recursive: true });
  symlinkSync(cursor, project);
  expect(await run()).toBe(1);
  expect(read(cursor)).toBe(original);
});

it("does not replace a file changed at the prompt", async () => {
  file(claude, original);
  file(cursor, original);
  expect(
    await run("init", {
      ask: () => {
        file(cursor, "{}");
        return Promise.resolve("install");
      },
    }),
  ).toBe(1);
  expect(read(cursor)).toBe("{}");
  expect(read(claude)).toBe(original);
  expect(readdirSync(keys)).toEqual(["service.key"]);
});

it.each(["client", "original", "receipt.json"])(
  "refuses the entire restore if the %s changed",
  async (what) => {
    file(claude, original);
    file(cursor, original);
    expect(await run()).toBe(0);
    const installed = read(claude);
    const folder = dirname(entry(cursor).args[2]!);
    file(what === "client" ? cursor : join(folder, what), "{}");
    expect(await run("uninstall")).toBe(1);
    expect(read(claude)).toBe(installed);
    expect(read(cursor)).not.toBe(original);
  },
);

it("fails without a working local API and never sends the key to other hosts", async () => {
  file(cursor, original);
  env.CONSENT_API_URL = "https://other.example";
  expect(await run()).toBe(1);
  expect(fetchApi).not.toHaveBeenCalled();
  delete env.CONSENT_API_URL;
  fetchApi.mockImplementationOnce((url, init) =>
    Promise.resolve(
      provenResponse(service, url, init, "private test value", 401),
    ),
  );
  expect(await run()).toBe(1);
  expect(output.join("\n")).not.toContain("private test value");
  expect(read(cursor)).toBe(original);
  expect(readdirSync(keys)).toEqual(["service.key"]);
});

it("keeps all clients intact after a missing runtime file and permits a retry", async () => {
  file(claude, original);
  file(cursor, original);
  expect(await run("init", { assets: join(home, "missing") })).toBe(1);
  expect(read(claude)).toBe(original);
  expect(read(cursor)).toBe(original);
  expect(await run()).toBe(0);
});

it("stops on Ctrl-C without creating a backup", async () => {
  file(cursor, original);
  expect(
    await run("init", { ask: () => Promise.reject(new PromptAborted()) }),
  ).toBe(130);
  expect(read(cursor)).toBe(original);
  expect(readdirSync(keys)).toEqual(["service.key"]);
});

it("refuses to mix a reserved prototype key with supported upstreams", async () => {
  const body =
    '{"mcpServers":{"__proto__":{"command":"other"},"test":{"command":"local"}}}';
  file(cursor, body);
  expect(await run()).toBe(1);
  expect(read(cursor)).toBe(body);
});

it("rejects unknown arguments without opening the settings or the API", async () => {
  expect(await run("start")).toBe(2);
  expect(fetchApi).not.toHaveBeenCalled();
});

it("rejects a missing service key even if the shell has a development key", async () => {
  file(cursor, original);
  env.CONSENT_SERVICE_SECRET_FILE = join(keys, "missing");
  env.CONSENT_DEV_SECRETS_IN_ENV = "1";
  env.CONSENT_SERVICE_SECRET = randomBytes(32).toString("base64");
  expect(await run()).toBe(1);
  expect(read(cursor)).toBe(original);
  expect(fetchApi).not.toHaveBeenCalled();
});

it("passes the path of every key and credential file that was moved, never a value", async () => {
  file(cursor, original);
  const secret = randomBytes(32).toString("base64");
  const moved: Record<string, string> = {};
  for (const name of [
    "APPROVER_SECRET",
    "APPROVER_PUBLIC_KEY",
    "AUDIT_KEY",
    "AUDIT_ANCHOR",
    "SESSION_SECRET",
    "FORWARDER_SECRET",
    "VAPID_KEY",
    ...Object.values(CREDENTIAL_FILES).map(([variable]) =>
      variable.slice("CONSENT_".length, -"_FILE".length),
    ),
  ]) {
    const path = join(home, "elsewhere", name);
    file(path, secret);
    moved[`CONSENT_${name}_FILE`] = path;
  }
  Object.assign(env, moved, {
    CONSENT_APPROVER_SECRET: secret,
    CONSENT_DATA_KEY: secret,
    DATABASE_URL: `postgres://u:${secret}@127.0.0.1/c`,
  });
  expect(await run()).toBe(0);
  const passed = entry(cursor).env!;
  expect(passed).toEqual({
    XDG_CONFIG_HOME: dirname(keys),
    CONSENT_SERVICE_SECRET_FILE: join(keys, "service.key"),
    ...moved,
  });
  expect(read(cursor) + output.join("\n")).not.toContain(secret);
  // What it is for: the installed gateway protects them where they are.
  const config = entry(cursor).args[2]!;
  const paths = protectedPathsFor(
    await loadConfig(config, passed),
    config,
    passed,
    home,
  ).paths.map((p) => p.path);
  expect(paths).toEqual(expect.arrayContaining(Object.values(moved)));
});

it("passes the audit log's path before the log exists, but only as an absolute path to a file", async () => {
  file(cursor, original);
  const pastedKey = `/${randomBytes(32).toString("base64").slice(1)}`;
  for (const value of [
    "",
    "logs/audit.log",
    join(home, ".cursor"),
    pastedKey,
  ]) {
    output = [];
    env.CONSENT_AUDIT_ANCHOR_FILE = value;
    expect(await run(), value).toBe(1);
    expect(read(cursor)).toBe(original);
    expect(output.join("\n")).toContain("CONSENT_AUDIT_ANCHOR_FILE");
    expect(output.join("\n")).not.toContain(pastedKey);
  }
  const log = join(home, "not-yet", "audit.log");
  env.CONSENT_AUDIT_ANCHOR_FILE = log;
  expect(await run()).toBe(0);
  const { args, env: passed } = entry(cursor);
  expect(passed!.CONSENT_AUDIT_ANCHOR_FILE).toBe(log);
  // Protected before it is there; the installer does not create it.
  expect(existsSync(dirname(log))).toBe(false);
  expect(
    protectedPathsFor(
      await loadConfig(args[2]!, passed),
      args[2]!,
      passed,
      home,
    ).paths.map((p) => p.path),
  ).toContain(log);
});

it("stops, naming the variable and never its value, when one does not name a file", async () => {
  file(cursor, original);
  for (const value of ["", "keys/a.pub", "/c2VjcmV0", join(home, ".cursor")]) {
    output = [];
    env.CONSENT_APPROVER_PUBLIC_KEY_FILE = value;
    expect(await run(), value).toBe(1);
    expect(read(cursor)).toBe(original);
    expect(output.join("\n")).toContain("CONSENT_APPROVER_PUBLIC_KEY_FILE");
    if (value) expect(output.join("\n")).not.toContain(value);
  }
});

it("does not accept a different backup at the uninstall prompt", async () => {
  file(cursor, original);
  expect(await run()).toBe(0);
  const installed = read(cursor);
  const folder = dirname(entry(cursor).args[2]!);
  expect(
    await run("uninstall", {
      ask: () => {
        file(join(folder, "original"), "changed");
        return Promise.resolve("uninstall");
      },
    }),
  ).toBe(1);
  expect(read(cursor)).toBe(installed);
});

it("protects private settings when a link takes the place of the key directory", async () => {
  file(cursor, original);
  const other = join(home, "alternative");
  mkdirSync(other);
  symlinkSync(keys, join(other, "consent-layer"), "dir");
  env.XDG_CONFIG_HOME = other;
  expect(await run()).toBe(1);
  expect(read(cursor)).toBe(original);
});

it("shows the approvals URL again without overwriting a gateway or calling the API", async () => {
  file(cursor, original);
  expect(await run()).toBe(0);
  fetchApi.mockClear();
  output = [];
  expect(await run()).toBe(0);
  expect(output).toContain("Open http://localhost:3000");
  expect(fetchApi).not.toHaveBeenCalled();
});

it("refuses to report a successful restore if a gateway is present without its backup directory", async () => {
  file(claude, original);
  file(cursor, original);
  expect(await run()).toBe(0);
  const previous = read(claude);
  const folder = dirname(entry(cursor).args[2]!);
  renameSync(folder, folder + ".moved");
  const ask = vi.fn(() => Promise.resolve("uninstall"));
  expect(await run("uninstall", { ask })).toBe(1);
  expect(ask).not.toHaveBeenCalled();
  expect(read(claude)).toBe(previous);
  expect(output.join("\n")).toContain("Cannot find the Cursor backup");
});

it("warns before a project can run a server and omits old command details on restoration", async () => {
  file(project, original);
  expect(await run()).toBe(0);
  expect(output.join("\n")).toContain("Review the original server commands");
  env.CONSENT_SERVICE_SECRET_FILE = join(home, "changed-key-path");
  output = [];
  expect(await run("uninstall")).toBe(0);
  expect(output.join("\n")).not.toContain("changed-key-path");
  expect(output.join("\n")).not.toContain("private test value");
});
