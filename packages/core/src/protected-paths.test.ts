import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { decide } from "./decide.js";
import type { Manifest } from "./manifest.js";
import { type ProtectedPaths, findProtectedPath } from "./protected-paths.js";

// A workspace like a real one: the agent works in `work/`, the gateway's state dir sits inside it
// (the default), and the approver key lives under the user's config dir.
const root = realpathSync(mkdtempSync(join(tmpdir(), "consent-paths-")));
const home = join(root, "home");
const work = join(home, "work");
const state = join(work, ".consent-layer");
const keyDir = join(home, ".config", "consent-layer");
const key = join(keyDir, "approver.key");
for (const dir of [work, state, keyDir, join(work, "sub")])
  mkdirSync(dir, { recursive: true });
writeFileSync(join(work, ".env"), "SECRET=1");
writeFileSync(join(work, "notes.txt"), "hello");
writeFileSync(join(state, "offline-events.jsonl"), "");
writeFileSync(key, "k");
symlinkSync(join(work, ".env"), join(work, "innocent.txt"));
symlinkSync(join(work, ".env.local"), join(work, "dangling.txt")); // target does not exist yet
symlinkSync(keyDir, join(work, "keys"));
symlinkSync(state, join(work, "sub", "cache"));
symlinkSync(join(work, "loop-b"), join(work, "loop-a"));
symlinkSync(join(work, "loop-a"), join(work, "loop-b"));

const spec: ProtectedPaths = {
  base_dir: work,
  home_dir: home,
  paths: [
    { path: state, label: "Consent Layer's state directory" },
    { path: key, label: "the approver secret file" },
    {
      path: join(work, "consent.config.json"),
      label: "the Consent Layer config file",
    },
  ],
};
const hit = (params: unknown, risk = 0) =>
  findProtectedPath(params, spec, risk)?.what;

describe("protected paths", () => {
  it.each([
    [".env"],
    ["./.env"],
    ["sub/../.env"],
    ["sub/../../work/.env"],
    ["../work/./sub/../.env"],
    [join(work, ".env")],
    ["~/work/.env"],
    [pathToFileURL(join(work, ".env")).href],
    [".env.local"],
    [".env.production"],
    ["sub/.env"],
  ])("blocks %s (.env* by name, after resolving traversal)", (path) => {
    expect(hit({ path })).toBe("a .env file");
  });

  it.each([
    [".ENV"],
    [".Env.Local"],
    ["SUB/../.eNv"],
    [".e\u200Bnv"], // zero-width space
    ["\uFF0Eenv"], // fullwidth full stop
    [".env."], // Windows drops the trailing dot
    [".env "],
    ["sub\\..\\.env"], // Windows separators
    [" .env"],
  ])("blocks case, Unicode and separator tricks: %j", (path) => {
    expect(hit({ path })).toBe("a .env file");
  });

  it("follows symlinks, including a dangling one a write would create", () => {
    expect(hit({ path: "innocent.txt" })).toBe("a .env file");
    expect(hit({ path: "dangling.txt" }, 2)).toBe("a .env file");
    expect(hit({ path: "keys/approver.key" })).toBe("the approver secret file");
    expect(hit({ path: "sub/cache/offline-events.jsonl" })).toBe(
      "Consent Layer's state directory",
    );
    expect(hit({ path: "loop-a" })).toBeUndefined(); // a link loop is not a hang
  });

  it("blocks the state directory, the approver key and the config file, inside and by case", () => {
    expect(hit({ path: ".consent-layer/offline-events.jsonl" })).toBe(
      "Consent Layer's state directory",
    );
    expect(hit({ path: ".CONSENT-LAYER" })).toBe(
      "Consent Layer's state directory",
    );
    expect(hit({ path: "~/.config/consent-layer/approver.key" })).toBe(
      "the approver secret file",
    );
    expect(hit({ path: "~/.CONFIG/Consent-Layer/APPROVER.KEY" })).toBe(
      "the approver secret file",
    );
    expect(hit({ path: "consent.config.json" })).toBe(
      "a Consent Layer config file",
    );
    expect(hit({ path: "/elsewhere/Consent.Config.JSON" })).toBe(
      "a Consent Layer config file",
    );
  });

  it("refuses writes to a directory holding a protected path, but allows reading it", () => {
    expect(hit({ path: "." }, 0)).toBeUndefined(); // list the workspace
    expect(hit({ source: ".", destination: "/tmp/x" }, 2)).toBe(
      "Consent Layer's state directory",
    );
    expect(hit({ path: "~/.config" }, 3)).toBe("the approver secret file");
  });

  it("looks at every path-like param, nested and in arrays, and only those", () => {
    expect(hit({ paths: ["notes.txt", ".env"] })).toBe("a .env file");
    expect(hit({ source: "notes.txt", destination: ".env" }, 2)).toBe(
      "a .env file",
    );
    expect(hit({ files: [{ filePath: ".env" }] })).toBe("a .env file");
    expect(
      hit({ edits: [{ old_text: ".env" }], path: "notes.txt" }),
    ).toBeUndefined();
    expect(hit({ body: ".env", to: ".env", query: ".env" })).toBeUndefined();
    expect(hit({ path: "notes.txt" })).toBeUndefined();
    expect(hit({ path: "env.txt" })).toBeUndefined();
    expect(hit({ path: "sub/config.json" })).toBeUndefined();
  });
});

describe("decide: protected paths come right after the kill switch", () => {
  const readFile: Manifest = {
    action: "filesystem.read_file",
    risk: 0,
    reversible: true,
    external: false,
    affects: ["data"],
    description: "Read a file.",
  };

  it("denies a read of .env before any other rule, but after the kill switch", () => {
    const action = {
      manifest: readFile,
      params: { path: "../work/.env" },
      provenance: "user" as const,
    };
    expect(decide(action, { protected_paths: spec })).toMatchObject({
      decision: "DENY",
      rule_id: "protected_path",
      reason:
        'Blocked: "path" points at a .env file, which agents may not read or change.',
    });
    expect(
      decide(action, { protected_paths: spec, kill_switch: true }).rule_id,
    ).toBe("kill_switch");
    expect(
      decide(
        { ...action, params: { path: "notes.txt" } },
        { protected_paths: spec },
      ).decision,
    ).toBe("ALLOW");
  });
});
