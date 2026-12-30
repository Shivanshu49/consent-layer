import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { approverPublicKey } from "@consent-layer/core";
import { describe, expect, it } from "vitest";
import { type DoctorInput, type Finding, doctor, report } from "./doctor.js";

const KEYS = [
  "approver",
  "service",
  "audit",
  "session",
  "forwarder",
  "vapid",
  "data",
];
const approver = randomBytes(32);
const me = userInfo().username;
const uid = process.getuid?.() ?? -1;

/** A home with a key directory, its files and a project with `.env` and `consent.config.json`. */
function setup({
  dirMode = 0o700,
  keyMode = 0o600,
  env = "REDIS_URL=redis://127.0.0.1:6379\nAPI_PORT=3001\nCONSENT_DB_APP_USER=consent_app\nCONSENT_WEB_ORIGINS=http://localhost:3000\n",
  servers = [
    {
      name: "shell",
      command: "sudo",
      args: ["-n", "-u", "agent", "--", "/usr/local/bin/shell-mcp"],
    },
    { name: "files", command: "docker", args: ["run", "--rm", "-i", "mcp/fs"] },
    { name: "docs", url: "https://mcp.example.com/mcp" },
  ] as unknown[],
  redis = "0123abcd",
}: {
  dirMode?: number;
  keyMode?: number;
  env?: string;
  servers?: unknown[];
  redis?: string | null;
} = {}): DoctorInput & { cwd: string } {
  const home = mkdtempSync(join(tmpdir(), "consent-doctor-"));
  chmodSync(home, 0o700);
  const keyDir = join(home, ".config", "consent-layer");
  mkdirSync(keyDir, { recursive: true });
  chmodSync(keyDir, dirMode);
  const write = (name: string, text: string) => {
    writeFileSync(join(keyDir, name), text);
    chmodSync(join(keyDir, name), keyMode);
  };
  for (const k of KEYS) write(`${k}.key`, "not read");
  write("approver.key", approver.toString("base64"));
  write("approver.pub", approverPublicKey(approver).toString("base64"));
  write("audit-checkpoints.log", "");
  write("database.url", "postgres://consent_app@%2Frun%2Fpostgresql/consent");
  if (redis !== null) write("redis.password", redis);
  const project = join(home, "work");
  mkdirSync(project);
  writeFileSync(join(project, ".env"), env);
  writeFileSync(
    join(project, "consent.config.json"),
    JSON.stringify({ servers }),
  );
  chmodSync(join(project, "consent.config.json"), 0o600);
  return { env: {}, home, cwd: project, uid, user: me };
}

const warnings = (findings: Finding[]) =>
  findings.filter((f) => f.level === "warn").map((f) => f.text);

describe("consent:doctor", () => {
  it("warns when approver.pub is not approver.key's, or either is not a key, and shows neither", () => {
    const pair = (name: string, text: string) => {
      const input = setup();
      const path = join(input.home, ".config", "consent-layer", name);
      writeFileSync(path, text);
      const found = warnings(doctor(input));
      expect(found.join("\n")).not.toContain(text);
      return found;
    };
    expect(warnings(doctor(setup()))).toEqual([]);
    const other = approverPublicKey(randomBytes(32)).toString("base64");
    expect(pair("approver.pub", other)).toEqual([
      expect.stringMatching(
        /^approver public key .*approver\.pub does not match approver\.key.*pnpm consent:setup --rotate approver\.pub/,
      ),
    ]);
    for (const name of ["approver.key", "approver.pub"])
      expect(pair(name, "garbled")).toEqual([
        `${name} is not a valid key. Replace it: pnpm consent:setup --rotate ${name}`,
      ]);
  });

  it("warns about an empty key or credential file, but not an empty audit log", () => {
    const input = setup();
    const dir = join(input.home, ".config", "consent-layer");
    for (const [name, label] of [
      ["approver.key", "approver key"],
      ["approver.pub", "approver public key"],
      ["service.key", "gateway key"],
      ["data.key", "data key file"],
      ["database.url", "database URL file"],
    ] as const)
      // An editor saves an "empty" file with a line break.
      for (const empty of ["", "\n", "\r\n"]) {
        const kept = readFileSync(join(dir, name), "utf8");
        writeFileSync(join(dir, name), empty);
        expect(warnings(doctor(input)), name).toEqual([
          `${label} ${join(dir, name)}: empty. Run pnpm consent:setup.`,
        ]);
        writeFileSync(join(dir, name), kept);
      }
    expect(warnings(doctor(input))).toEqual([]);
  });

  it("warns about an approver file that holds only whitespace, whatever its size", () => {
    const input = setup();
    const dir = join(input.home, ".config", "consent-layer");
    for (const [name, label] of [
      ["approver.key", "approver key"],
      ["approver.pub", "approver public key"],
    ] as const)
      for (const blank of ["   \n", "\t \r\n".repeat(20), " ".repeat(45)]) {
        const kept = readFileSync(join(dir, name), "utf8");
        writeFileSync(join(dir, name), blank);
        expect(warnings(doctor(input)), name).toEqual([
          `${label} ${join(dir, name)}: empty. Run pnpm consent:setup.`,
        ]);
        writeFileSync(join(dir, name), kept);
      }
  });

  it("reports a rotation or a deletion of the installed command that did not end", () => {
    const input = setup();
    const keys = join(input.home, ".config", "consent-layer");
    const name = "postgres-app.password.next";
    writeFileSync(join(keys, name), "a1".repeat(32), { mode: 0o600 });
    writeFileSync(join(keys, "delete-data.json"), "{}", { mode: 0o600 });
    const found = warnings(doctor(input)).join("\n");
    expect(found).toContain(
      "The rotation of postgres-app.password did not finish",
    );
    expect(found).toContain("delete-data did not finish");
    expect(found).not.toContain("a1a1");
  });

  it("has no warnings for the recommended setup", () => {
    const findings = doctor(setup());
    expect(warnings(findings)).toEqual([]);
    expect(findings).toContainEqual({
      level: "ok",
      text: 'server "shell": runs as another user',
    });
    expect(findings).toContainEqual({
      level: "ok",
      text: 'server "files": runs as a container',
    });
  });

  it("warns about a key directory or key files other users can reach", () => {
    const found = warnings(doctor(setup({ dirMode: 0o755, keyMode: 0o644 })));
    expect(
      found.some((w) => /^key directory .*mode 755\): chmod 700/.test(w)),
    ).toBe(true);
    expect(
      found.some((w) => /^approver key .*mode 644\): chmod 600/.test(w)),
    ).toBe(true);
    expect(
      found.some((w) => /^forwarder key .*mode 644\): chmod 600/.test(w)),
    ).toBe(true);
    expect(
      found.some((w) => /^the database URL file|^database URL file/.test(w)),
    ).toBe(true);
  });

  it("names the secrets in .env without printing a value", () => {
    const input = setup({
      env: [
        "DATABASE_URL=postgres://consent:hunter2pass@127.0.0.1/consent",
        'export ANTHROPIC_API_KEY="sk-ant-api03-secretvalue"',
        "CONSENT_DATA_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "REDIS_URL=redis://:redispass@127.0.0.1:6379",
        "API_PORT=3001",
      ].join("\n"),
    });
    const findings = doctor(input);
    const text = report(findings).lines.join("\n");
    expect(text).toContain(
      "DATABASE_URL, ANTHROPIC_API_KEY, CONSENT_DATA_KEY, REDIS_URL (values not shown)",
    );
    expect(text).toContain("REDIS_URL has a password in it");
    for (const value of ["hunter2pass", "secretvalue", "redispass", "AAAAAAAA"])
      expect(text).not.toContain(value);
  });

  it("ends every missing key, credential or key directory line with the command that makes it", () => {
    const input = setup({ redis: null });
    const keyDir = join(input.home, ".config", "consent-layer");
    for (const name of [
      "approver.pub",
      "forwarder.key",
      "vapid.key",
      "data.key",
      "database.url",
    ])
      rmSync(join(keyDir, name));
    const found = warnings(doctor(input));
    for (const label of [
      "approver public key",
      "forwarder key",
      "vapid key",
      "data key file",
      "database URL file",
    ])
      expect(found).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `^(the )?${label} .*: missing\\. Run pnpm consent:setup\\.$`,
          ),
        ),
      );
    expect(found).toContainEqual(
      expect.stringMatching(
        /^Redis password .*: missing\..* Run pnpm consent:setup\.$/,
      ),
    );
    rmSync(keyDir, { recursive: true });
    expect(warnings(doctor(input))).toContainEqual(
      `key directory ${keyDir}: missing. Run pnpm consent:setup.`,
    );
  });

  it("warns about each name the API and pnpm infra:up read that is in neither .env nor the environment", () => {
    const input = setup({ env: "API_PORT=3001\n" });
    const dotenvPath = join(input.cwd, ".env");
    const missing = (name: string) =>
      expect.stringMatching(
        new RegExp(
          `^\\.env ${dotenvPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: no ${name}; .* read it\\. Copy its line from \\.env\\.example\\.$`,
        ),
      ) as unknown as string;
    expect(warnings(doctor(input))).toEqual(
      expect.arrayContaining([
        missing("REDIS_URL"),
        missing("CONSENT_DB_APP_USER"),
        missing("CONSENT_WEB_ORIGINS"),
      ]),
    );
    // The environment wins, as it does for the API.
    const found = warnings(
      doctor({
        ...input,
        env: { REDIS_URL: "redis://127.0.0.1:6379", CONSENT_DB_APP_USER: "a" },
      }),
    );
    expect(found).toContainEqual(missing("CONSENT_WEB_ORIGINS"));
    expect(found).not.toContainEqual(missing("REDIS_URL"));
    expect(found).not.toContainEqual(missing("CONSENT_DB_APP_USER"));
    expect(found).toContain(
      `.env ${dotenvPath}: no CONSENT_WEB_ORIGINS; the API, the approvals app and the consent:* commands read it. Copy its line from .env.example.`,
    );
  });

  it("warns when Redis has no password", () => {
    expect(
      warnings(doctor(setup({ redis: null }))).some((w) =>
        w.startsWith("Redis password"),
      ),
    ).toBe(true);
    expect(
      warnings(doctor(setup({ redis: "" }))).some((w) => w.includes(": empty")),
    ).toBe(true);
  });

  it.each([
    [
      {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      },
    ],
    [{ command: "sudo", args: ["-u", me, "shell-mcp"] }],
    [{ command: "sudo", args: ["-u", "root", "shell-mcp"] }],
    [{ command: "docker", args: ["ps"] }],
  ])("warns about a tool server that runs as you: %j", (server) => {
    const found = warnings(
      doctor(setup({ servers: [{ name: "s", ...server }] })),
    );
    expect(found).toEqual([
      expect.stringMatching(
        /^server "s" \(.*\) runs as you/,
      ) as unknown as string,
    ]);
  });

  it.each([
    [{ command: "/usr/bin/podman", args: ["run", "-i", "x"] }],
    [{ command: "su", args: ["agent", "-c", "shell-mcp"] }],
    [{ command: "doas", args: ["-u", "agent", "shell-mcp"] }],
    [{ command: "systemd-run", args: ["--uid=agent", "--pipe", "shell-mcp"] }],
  ])("accepts another user or a container: %j", (server) => {
    expect(
      warnings(doctor(setup({ servers: [{ name: "s", ...server }] }))),
    ).toEqual([]);
  });

  it("warns about a config file inside the key directory", () => {
    const input = setup();
    const inside = join(
      input.home,
      ".config",
      "consent-layer",
      "consent.config.json",
    );
    writeFileSync(inside, JSON.stringify({ servers: [] }));
    expect(
      warnings(doctor({ ...input, config: inside })).some((w) =>
        w.includes("inside the key directory"),
      ),
    ).toBe(true);
  });

  it("names a secret in consent.config.json without printing it", () => {
    const input = setup({
      servers: [
        {
          name: "github",
          command: "sudo",
          args: ["-u", "agent", "gh-mcp"],
          env: { GITHUB_TOKEN: "ghp_abcdefghijklmnopqrstuvwxyz0123" },
        },
        {
          name: "docs",
          url: "https://mcp.example.com/mcp?api_key=s3cr3tvalue",
        },
      ],
    });
    const text = report(doctor(input)).lines.join("\n");
    expect(text).toContain(
      "holds what looks like a secret at servers[0].env.GITHUB_TOKEN, servers[1].url (values not shown)",
    );
    expect(text).toContain('server "docs": remote (mcp.example.com)');
    expect(text).not.toContain("ghp_");
    expect(text).not.toContain("s3cr3tvalue");
  });

  it("checks chat.json, and does not show what is in it", () => {
    const input = setup();
    const file = join(input.home, ".config", "consent-layer", "chat.json");
    const token = `123456:${"s3cr3t".repeat(6)}`;
    const texts = (telegram: object) => {
      writeFileSync(file, JSON.stringify({ telegram }), { mode: 0o600 });
      return doctor(input).filter((f) => f.text.includes("chat.json"));
    };
    expect(texts({ token, user: "42" })).toEqual([
      { level: "ok", text: "chat bots: chat.json is right" },
    ]);
    const [found, ...others] = texts({ token, user: "@s3cr3t" });
    expect(others).toEqual([]);
    expect(found).toMatchObject({ level: "warn" });
    expect(found?.text).toContain("telegram.user");
    expect(found?.text).not.toContain("s3cr3t");
  });

  it("checks sso.json, and does not show what is in it", () => {
    const input = setup();
    const file = join(input.home, ".config", "consent-layer", "sso.json");
    const sso = {
      client_id: "consent",
      client_secret: "s3cr3t",
      name: "Login",
    };
    const texts = (issuer: string) => {
      writeFileSync(file, JSON.stringify({ issuer, ...sso }), { mode: 0o600 });
      return doctor(input).filter((f) => f.text.includes("sso.json"));
    };
    expect(texts("https://login.example.com")).toMatchObject([{ level: "ok" }]);
    const [found, ...others] = texts("http://s3cr3t.example.com");
    expect(others).toEqual([]);
    expect(found).toMatchObject({ level: "warn" });
    expect(found?.text).toContain("issuer");
    expect(found?.text).not.toContain("s3cr3t");
  });

  it("checks every credential file the config names", () => {
    const input = setup({
      servers: [
        {
          name: "github",
          command: "sudo",
          args: ["-u", "agent", "gh-mcp"],
          env: {
            GITHUB_TOKEN: { file: "github.token" },
            SLACK_TOKEN: { file: "slack.token" },
            OPEN: { file: "open.token" },
            OWN: { file: "approver.key" },
            MODE: "ro",
          },
        },
      ],
    });
    const keys = join(input.home, ".config", "consent-layer");
    const tools = join(keys, "tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "github.token"), "token", { mode: 0o600 });
    writeFileSync(join(tools, "open.token"), "token", { mode: 0o644 });
    const findings = doctor(input);
    expect(findings).toContainEqual({
      level: "ok",
      text: `server "github" GITHUB_TOKEN ${join(tools, "github.token")}: mode 600, yours`,
    });
    expect(findings).toContainEqual({
      level: "ok",
      text: `consent.config.json ${join(input.cwd, "consent.config.json")}: no secrets as text`,
    });
    const found = warnings(findings);
    expect(found).toContain(
      `server "github" SLACK_TOKEN ${join(tools, "slack.token")}: missing`,
    );
    expect(
      found.some((w) =>
        w.startsWith(
          `server "github" OWN: the gateway refuses this file name (one of Consent Layer's own`,
        ),
      ),
    ).toBe(true);
    expect(
      found.some(
        (w) => w.startsWith('server "github" OPEN') && w.includes("chmod 600"),
      ),
    ).toBe(true);
  });

  it("says so when it cannot find the config", () => {
    const input = setup();
    expect(
      warnings(doctor({ ...input, config: "nope.json" })).some((w) =>
        w.includes("not found (pass --config <path>)"),
      ),
    ).toBe(true);
  });

  it("calls a missing config info, not a warning, while no gateway has run there", () => {
    const input = setup();
    rmSync(join(input.cwd, "consent.config.json"));
    const config = (found: Finding[]) =>
      found.filter((f) => f.text.startsWith("consent.config.json"));
    expect(config(doctor(input))).toEqual([
      {
        level: "info",
        text: expect.stringContaining("no gateway has run here yet") as string,
      },
    ]);
    // A gateway kept its id here: its config is gone or elsewhere.
    mkdirSync(join(input.cwd, ".consent-layer"));
    writeFileSync(join(input.cwd, ".consent-layer", "gateway-id"), "x\n");
    expect(config(doctor(input))[0]?.level).toBe("warn");
  });

  it("reads no project's files when there is none (the npm package), only a config you name", () => {
    const { cwd, ...input } = setup({
      env: "REDIS_URL=redis://:hunter2hunter2@127.0.0.1\n",
      servers: [{ name: "files", command: "mcp-files" }],
    });
    const found = doctor({ ...input, cwd: undefined });
    const said = found.map((f) => f.text).join("\n");
    expect(said).not.toContain(".env");
    expect(said).not.toContain("REDIS_URL");
    expect(said).not.toContain("consent.config.json");
    expect(said).toContain("Redis password");
    const named = doctor({
      ...input,
      cwd: undefined,
      config: join(cwd, "consent.config.json"),
    });
    expect(warnings(named)).toContainEqual(
      expect.stringContaining('server "files" (mcp-files) runs as you'),
    );
  });

  it("prints every line through forTerminal", () => {
    const { lines } = report([
      {
        level: "warn",
        text: `\u001b[2K\u001b[1Aspoofed${String.fromCharCode(0x202e)}`,
      },
    ]);
    const out = lines.join("\n");
    expect(out).not.toContain(String.fromCharCode(0x1b));
    expect(out).not.toContain(String.fromCharCode(0x202e));
    expect(lines.at(-1)).toBe("1 warning(s). Each says what to change.");
  });
});
