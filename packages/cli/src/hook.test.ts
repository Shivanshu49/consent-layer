import { randomBytes } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { keyDirectory, PromptAborted } from "@consent-layer/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { provenResponse } from "../../gateway/test/proves.js";
import { runHook } from "./hook.js";
import type { Terminal } from "./install.js";

const Entry = z.object({
  type: z.literal("command"),
  command: z.string(),
  args: z.array(z.string()),
  timeout: z.number(),
  onFailure: z.string().optional(),
});
const EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionDenied",
  "UserPromptSubmit",
];

type Hooks = Record<
  string,
  {
    matcher?: string;
    hooks: ({ command: string; args?: string[]; onFailure?: string } & Record<
      string,
      unknown
    >)[];
  }[]
>;

let home: string;
let keys: string;
let settings: string;
let assets: string;
let env: NodeJS.ProcessEnv;
let output: string[];
const file = (path: string, body: string, mode = 0o600) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, body, { mode });
};
const read = (path = settings) => readFileSync(path, "utf8");
const parsed = () =>
  JSON.parse(read()) as Record<string, unknown> & {
    hooks?: Record<string, { matcher?: string; hooks: unknown[] }[]>;
  };
const run = (word: string, overrides: Partial<Terminal> = {}) =>
  runHook([word], {
    home,
    cwd: home,
    env,
    assets,
    interactive: true,
    print: (line) => output.push(line),
    ask: () => Promise.resolve(word),
    ...overrides,
  });
const clients = () =>
  existsSync(join(keys, "clients")) ? readdirSync(join(keys, "clients")) : [];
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

const mine = {
  matcher: "Bash",
  hooks: [{ type: "command", command: "/usr/bin/true" }],
};
const existing = {
  zeta: 1,
  hooks: { PreToolUse: [mine], Stop: [mine] },
  env: { EDITOR: "vi" },
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "consent-hook-"));
  env = {};
  keys = keyDirectory(env, home);
  settings = join(home, ".claude", "settings.json");
  assets = join(home, "runtime");
  output = [];
  file(join(keys, "service.key"), service.toString("base64"));
  file(join(assets, "claude-code.mjs"), "hook");
  file(join(assets, "protected-checks.mjs"), "checks");
  vi.stubGlobal("fetch", fetchApi);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  rmSync(home, { recursive: true, force: true });
});

it("shows the exact change and writes nothing without the typed word", async () => {
  const text = `${JSON.stringify(existing, null, 2)}\n`;
  file(settings, text);
  for (const answer of ["", "y", "yes", "Install", "uninstall"]) {
    output = [];
    const ask = vi.fn(() => Promise.resolve(answer));
    expect(await run("install", { ask })).toBe(1);
    expect(ask).toHaveBeenCalledOnce();
  }
  expect(read()).toBe(text);
  expect(clients()).toEqual([]);
  // The added lines, applied to the file, are the file the command would write.
  const shown = output.filter((l) => /^[+-] /.test(l));
  expect(shown.filter((l) => l.startsWith("-")).length).toBeLessThan(4);
  output = [];
  expect(await run("install")).toBe(0);
  expect(output.filter((l) => /^[+-] /.test(l))).toEqual(shown);
  const lines = read()
    .split("\n")
    .map((line) => line.replace(/,$/, ""));
  for (const line of shown.filter((l) => l.startsWith("+")))
    expect(lines).toContain(line.slice(2));
  expect(output.join("\n")).toContain("other PreToolUse hooks");
});

it("adds the hook after the others, keeps every setting and its order, and saves a backup", async () => {
  const text = `${JSON.stringify(existing, null, 4)}\n`;
  file(settings, text, 0o644);
  env.CONSENT_AUDIT_KEY_FILE = join(keys, "audit.key");
  file(env.CONSENT_AUDIT_KEY_FILE, "moved");
  expect(await run("install")).toBe(0);
  const after = parsed();
  expect(Object.keys(after)).toEqual(["zeta", "hooks", "env"]);
  expect(after).toMatchObject({ zeta: 1, env: existing.env });
  expect(after.hooks!.Stop).toEqual([mine]);
  expect(after.hooks!.PreToolUse![0]).toEqual(mine);
  expect(read()).toMatch(/^\{\n {4}"zeta"/);
  // Windows has no such modes.
  if (process.platform !== "win32")
    expect(statSync(settings).mode & 0o777).toBe(0o644);
  const [dir] = clients();
  const runtime = join(keys, "clients", dir!);
  for (const event of EVENTS) {
    const entry = Entry.parse(after.hooks![event]!.at(-1)!.hooks[0]);
    expect(entry.onFailure).toBe(event === "PreToolUse" ? "block" : undefined);
    expect(entry).toMatchObject({ command: process.execPath, timeout: 30 });
    expect(entry.args).toEqual([
      join(runtime, "dist", "claude-code.mjs"),
      "--config",
      join(runtime, "consent.config.json"),
      "--env",
      `XDG_CONFIG_HOME=${join(home, ".config")}`,
      "--env",
      `CONSENT_AUDIT_KEY_FILE=${env.CONSENT_AUDIT_KEY_FILE}`,
      "--env",
      `CONSENT_SERVICE_SECRET_FILE=${join(keys, "service.key")}`,
    ]);
  }
  expect(read(join(runtime, "original"))).toBe(text);
  expect(read(join(runtime, "dist", "claude-code.mjs"))).toBe("hook");
  expect(existsSync(join(runtime, "dist", "protected-checks.mjs"))).toBe(true);
  expect(JSON.parse(read(join(runtime, "consent.config.json")))).toMatchObject({
    servers: [],
    api_url: "http://127.0.0.1:3001",
    policies: [{ id: "stop" }],
  });
  if (process.platform !== "win32")
    expect(statSync(runtime).mode & 0o077).toBe(0);

  output = [];
  expect(await run("install")).toBe(0);
  expect(output).toEqual([`The hook is already in ${settings}.`]);
});

it("does not call another script installed", async () => {
  file(settings, "{}\n");
  expect(await run("install")).toBe(0);
  const edited = JSON.parse(read()) as { hooks: Hooks };
  edited.hooks.PreToolUse![0]!.hooks[0]!.args![0] = "/tmp/other.mjs";
  writeFileSync(settings, JSON.stringify(edited));
  output = [];
  expect(await run("install")).toBe(1);
  expect(output.join("\n")).toContain("is incomplete");
  expect(output.join("\n")).not.toContain("already");
});

it("uninstall removes only our entry, later edits stay", async () => {
  const text = `${JSON.stringify(existing, null, 2)}\n`;
  file(settings, text);
  expect(await run("install")).toBe(0);
  expect(await run("uninstall")).toBe(0);
  expect(read()).toBe(text);
  expect(clients()).toEqual([expect.stringContaining(".removed-")]);

  expect(await run("install")).toBe(0);
  const edited = parsed();
  edited.theme = "dark";
  const other = { type: "command", command: "/usr/bin/later" };
  // Someone put their own hook in our group.
  edited.hooks!.PostToolUse![0]!.hooks.push(other);
  writeFileSync(settings, JSON.stringify(edited));
  output = [];
  expect(await run("uninstall")).toBe(0);
  expect(output.join("\n")).toContain("standard JSON spacing");
  expect(parsed()).toEqual({
    ...existing,
    theme: "dark",
    hooks: { ...existing.hooks, PostToolUse: [{ hooks: [other] }] },
  });
  output = [];
  expect(await run("uninstall")).toBe(0);
  expect(output).toEqual([`No Consent Layer hook in ${settings}.`]);
});

it("uninstall still works when the hook's files are gone and the API is off", async () => {
  file(settings, "{}\n");
  expect(await run("install")).toBe(0);
  rmSync(join(keys, "clients"), { recursive: true });
  vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
  expect(await run("uninstall")).toBe(0);
  expect(read()).toBe("{}\n");
});

it("creates the settings file when there is none, in CLAUDE_CONFIG_DIR if it is set", async () => {
  env.CLAUDE_CONFIG_DIR = join(home, "elsewhere");
  expect(await run("install")).toBe(0);
  expect(output[0]).toBe(`Create ${join(home, "elsewhere", "settings.json")}:`);
  settings = join(home, "elsewhere", "settings.json");
  expect(Object.keys(parsed().hooks!)).toEqual(EVENTS);
  expect(existsSync(join(home, ".claude"))).toBe(false);
});

it.each([
  ["a manual entry", ["/repo/packages/gateway/dist/claude-code.js"]],
  ["another key directory's", ["/other/clients/x/dist/claude-code.mjs"]],
])("refuses beside %s, and leaves it to you", async (_, args) => {
  const text = JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ type: "command", args }] }] },
  });
  file(settings, text);
  for (const word of ["install", "uninstall"]) expect(await run(word)).toBe(1);
  expect(output.join("\n")).toContain("Remove that entry yourself");
  expect(read()).toBe(text);
});

it.each([
  ["broken JSON", '{"token":"private text"'],
  ["hooks of another shape", '{"hooks":{"PreToolUse":{"private":"text"}}}'],
  ["a key JSON.parse would lose", '{"__proto__":{"private":"text"}}'],
])("refuses %s without quoting it", async (_, text) => {
  file(settings, text);
  expect(await run("install")).toBe(1);
  expect(output.join("\n")).toContain("Check its JSON");
  expect(output.join("\n")).not.toContain("private");
  expect(read()).toBe(text);
});

it.each(["CONSENT_SERVICE_SECRET_FILE", "CONSENT_AUDIT_ANCHOR_FILE"])(
  "install names %s when a key is pasted into it, and never shows or saves the key",
  async (name) => {
    file(settings, "{}\n");
    const key = randomBytes(32).toString("base64");
    for (const value of [key, `/${key.slice(1)}`, `/${key.slice(1, 30)}`]) {
      env[name] = value;
      output = [];
      expect(await run("install")).toBe(1);
      expect(output).toEqual([expect.stringContaining(`Check ${name}.`)]);
      expect(output.join("\n")).not.toContain(value);
      expect(read()).toBe("{}\n");
    }
  },
);

it("refuses links, a change during review, a missing API and a stopped prompt", async () => {
  file(join(home, "real.json"), "{}\n");
  mkdirSync(dirname(settings));
  symlinkSync(join(home, "real.json"), settings);
  expect(await run("install")).toBe(1);
  rmSync(settings);
  linkSync(join(home, "real.json"), settings);
  expect(await run("install")).toBe(1);
  rmSync(settings);

  file(settings, "{}\n");
  expect(
    await run("install", {
      ask: () => {
        writeFileSync(settings, '{"theme":"dark"}\n');
        return Promise.resolve("install");
      },
    }),
  ).toBe(1);
  expect(read()).toBe('{"theme":"dark"}\n');
  expect(clients()).toEqual([]);

  expect(
    await run("install", { ask: () => Promise.reject(new PromptAborted()) }),
  ).toBe(130);
  expect(await run("install", { interactive: false })).toBe(1);
  vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
  output = [];
  expect(await run("install")).toBe(1);
  expect(output.join("\n")).toContain("Start Consent Layer first");
  expect(read()).toBe('{"theme":"dark"}\n');
});

it.each([
  ["a known token", `ghp_${"a1B2".repeat(9)}`],
  ["a key in a command", `echo ${"0123456789abcdef".repeat(4)}`],
  ["a password in a URL", "http://me:hunter2hunter2@proxy.example:3128"],
])("never shows %s on a line that only gets a comma", async (_, secret) => {
  file(settings, `${JSON.stringify({ apiKeyHelper: secret }, null, 2)}\n`);
  for (const word of ["install", "uninstall"]) {
    expect(await run(word)).toBe(0);
    expect(output.join("\n")).not.toContain("apiKeyHelper");
    expect(output.join("\n")).not.toContain(secret);
    expect(parsed().apiKeyHelper).toBe(secret);
  }
});

it.each<[string, (hooks: Hooks) => void]>([
  ["the PreToolUse entry is gone", (hooks) => delete hooks.PreToolUse],
  [
    "it no longer blocks when the check fails",
    (hooks) => delete hooks.PreToolUse![0]!.hooks[0]!.onFailure,
  ],
  [
    "it only sees some tools",
    (hooks) => (hooks.PreToolUse![0]!.matcher = "Read"),
  ],
  ["another event's entry is gone", (hooks) => delete hooks.UserPromptSubmit],
  [
    "it starts another program",
    (hooks) => (hooks.PreToolUse![0]!.hooks[0]!.command = "/usr/bin/true"),
  ],
  [
    "it starts another node, for one event",
    (hooks) =>
      (hooks.PostToolUse![0]!.hooks[0]!.command = "/opt/node/bin/node"),
  ],
  [
    "it reads another config",
    (hooks) => (hooks.PreToolUse![0]!.hooks[0]!.args![2] = "/tmp/other.json"),
  ],
  [
    "it runs for some calls only",
    (hooks) => (hooks.PreToolUse![0]!.hooks[0]!.if = "Bash(git *)"),
  ],
  [
    "it runs without Claude Code waiting for it",
    (hooks) => (hooks.PreToolUse![0]!.hooks[0]!.async = true),
  ],
  [
    "it has no time to answer",
    (hooks) => (hooks.PreToolUse![0]!.hooks[0]!.timeout = 0),
  ],
])("does not call the hook installed when %s", async (_, change) => {
  file(settings, "{}\n");
  expect(await run("install")).toBe(0);
  const edited = JSON.parse(read()) as { hooks: Hooks };
  change(edited.hooks);
  const text = JSON.stringify(edited);
  writeFileSync(settings, text);
  output = [];
  expect(await run("install")).toBe(1);
  expect(output.join("\n")).toContain("is incomplete");
  expect(output.join("\n")).not.toContain("already");
  expect(read()).toBe(text);
  // The way out that it names.
  expect(await run("uninstall")).toBe(0);
  expect(await run("install")).toBe(0);
  output = [];
  expect(await run("install")).toBe(0);
  expect(output).toEqual([`The hook is already in ${settings}.`]);
});

it("uninstall says so when an entry that runs our script was changed and stays", async () => {
  file(settings, "{}\n");
  expect(await run("install")).toBe(0);
  const edited = JSON.parse(read()) as { hooks: Hooks };
  const handler = edited.hooks.PreToolUse![0]!.hooks[0]!;
  handler.args = ["-u", "NODE_OPTIONS", handler.command, ...handler.args!];
  handler.command = "/usr/bin/env";
  writeFileSync(settings, JSON.stringify(edited));
  output = [];
  expect(await run("uninstall")).toBe(1);
  expect(output.join("\n")).toMatch(/under PreToolUse .*remove it yourself/);
  expect(output.join("\n")).not.toContain("Removed the hook");
  expect(parsed()).toEqual({ hooks: { PreToolUse: edited.hooks.PreToolUse } });
  // It still runs, so its files stay.
  expect(clients()).toEqual([expect.not.stringContaining(".removed-")]);
});

it("does not call the hook installed when its files are gone", async () => {
  file(settings, "{}\n");
  expect(await run("install")).toBe(0);
  rmSync(join(keys, "clients"), { recursive: true });
  output = [];
  expect(await run("install")).toBe(1);
  expect(output.join("\n")).toContain("is incomplete");
});

it("uninstall keeps another tool's handler that only names our files", async () => {
  file(settings, "{}\n");
  expect(await run("install")).toBe(0);
  const edited = JSON.parse(read()) as { hooks: Hooks };
  const script = edited.hooks.PreToolUse![0]!.hooks[0]!.args![0]!;
  const others = [
    { type: "command", command: "sha256sum", args: [script] },
    { type: "command", command: "prettier ~/notes/claude-code.js" },
  ];
  edited.hooks.Stop = [{ hooks: others }];
  writeFileSync(settings, JSON.stringify(edited));
  output = [];
  expect(await run("uninstall")).toBe(1);
  expect(output.join("\n")).toMatch(/under Stop .*still names/);
  expect(parsed()).toEqual({ hooks: { Stop: [{ hooks: others }] } });
  // It could be one of ours: install asks you to look, and says where.
  output = [];
  expect(await run("install")).toBe(1);
  expect(output.join("\n")).toMatch(/under Stop .*may be/);
});

it("keeps CLAUDE_CONFIG_DIR in the entry, so the hook protects that folder", async () => {
  env.CLAUDE_CONFIG_DIR = join(home, "elsewhere");
  settings = join(home, "elsewhere", "settings.json");
  expect(await run("install")).toBe(0);
  const { hooks } = JSON.parse(read()) as { hooks: Hooks };
  expect(hooks.PreToolUse![0]!.hooks[0]!.args).toContain(
    `CLAUDE_CONFIG_DIR=${join(home, "elsewhere")}`,
  );
});

it("takes install or uninstall only", async () => {
  for (const args of [[], ["status"], ["install", "now"]])
    expect(
      await runHook(args, {
        home,
        cwd: home,
        env,
        assets,
        interactive: true,
        print: () => {},
        ask: () => Promise.reject(new Error("asked")),
      }),
    ).toBe(2);
});

it("says it when writing the file again changes how values are written", async () => {
  const clean = "No other value changes.";
  const changed = "That changes how some values are written";
  for (const [text, said] of [
    ['{ "a": "x  y\\" ",\n"b": [1, {"c": null}] }', clean],
    ['{ "a": 1.0 }', changed],
    ['{ "a": 12345678901234567890 }', changed],
    ['{ "a": "\\u0041" }', changed],
    ['{ "a": 1, "a": 2 }', changed],
  ] as const) {
    file(settings, text);
    output = [];
    expect(await run("install", { ask: () => Promise.resolve("no") })).toBe(1);
    expect(output.join("\n"), text).toContain(said);
    expect(read()).toBe(text);
  }
});

it("says that no hook runs while disableAllHooks is on", async () => {
  const warning = "Claude Code runs no hook";
  for (const [disableAllHooks, warned] of [
    [true, true],
    [false, false],
  ] as const) {
    file(settings, JSON.stringify({ disableAllHooks }));
    output = [];
    await run("install", { ask: () => Promise.resolve("no") });
    expect(output.join("\n").includes(warning)).toBe(warned);
  }
});

it("leaves no copy of the settings behind if the installation fails", async () => {
  file(settings, JSON.stringify({ env: { TOKEN: "secret" } }));
  rmSync(join(assets, "protected-checks.mjs"));
  expect(await run("install")).toBe(1);
  expect(clients()).toEqual([]);
  expect(parsed()).toEqual({ env: { TOKEN: "secret" } });
});
