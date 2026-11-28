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

  it("looks at every path-like param, nested and in arrays, and at values that look like paths", () => {
    expect(hit({ paths: ["notes.txt", ".env"] })).toBe("a .env file");
    expect(hit({ source: "notes.txt", destination: ".env" }, 2)).toBe(
      "a .env file",
    );
    expect(hit({ files: [{ filePath: ".env" }] })).toBe("a .env file");
    expect(
      hit({ edits: [{ old_text: ".env" }], path: "notes.txt" }),
    ).toBeUndefined();
    // Any value that is a protected file's name counts, whatever its param (M3); written content
    // never does.
    expect(hit({ body: ".env" })).toBe("a .env file");
    expect(hit({ content: ".env", newText: ".env" })).toBeUndefined();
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

  it("denies a read of .env before any other rule, but after the kill switch", async () => {
    const action = {
      manifest: readFile,
      params: { path: "../work/.env" },
      provenance: "user" as const,
    };
    expect(await decide(action, { protected_paths: spec })).toMatchObject({
      decision: "DENY",
      rule_id: "protected_path",
      reason:
        'Blocked: "path" points at a .env file, which agents may not read or change.',
    });
    expect(
      (await decide(action, { protected_paths: spec, kill_switch: true }))
        .rule_id,
    ).toBe("kill_switch");
    expect(
      (
        await decide(
          { ...action, params: { path: "notes.txt" } },
          { protected_paths: spec },
        )
      ).decision,
    ).toBe("ALLOW");
  });
});

describe("protected paths: every value is checked, or the call does not run", () => {
  const readMany: Manifest = {
    action: "filesystem.read_multiple_files",
    risk: 0,
    reversible: true,
    external: false,
    affects: ["data"],
    description: "Read several files.",
  };
  const read = (params: Record<string, unknown>) =>
    decide(
      { manifest: readMany, params, provenance: "user" },
      { protected_paths: spec },
    );

  it("checks the 201st path of a read (it used to stop at 200)", async () => {
    expect(
      await read({ paths: [...Array<string>(200).fill("notes.txt"), key] }),
    ).toMatchObject({
      decision: "DENY",
      rule_id: "protected_path",
    });
  });

  it("denies a read with more paths than it checks", async () => {
    expect(
      await read({ paths: Array<string>(1001).fill("notes.txt") }),
    ).toEqual({
      decision: "DENY",
      rule_id: "protected_path",
      reason:
        'Blocked: couldn\'t check every path in "paths" (more than 1,000, or nested deeper than 32), so it does not run.',
    });
  });

  it("denies a read nested deeper than it looks", async () => {
    let deep: unknown = "notes.txt";
    for (let i = 0; i < 34; i++) deep = [deep];
    expect((await read({ paths: deep })).reason).toContain(
      'couldn\'t check every path in "paths"',
    );
  });

  it.each([
    [{ uri: `file://${work}/.env` }, "uri"],
    [{ url: key }, "url"],
    [{ name: "~/.config/consent-layer/approver.key" }, "name"],
    [{ name: ".env" }, "name"],
    [{ name: "approver.key" }, "name"],
    [{ resource: { href: "../work/.env.local" } }, "resource"],
  ])(
    "treats a value that looks like a path as one, whatever its param is called: %j",
    (params, param) => {
      expect(findProtectedPath(params, spec, 0)?.param).toBe(param);
    },
  );

  it.each([
    { name: "service.key" },
    { query: "/search me" },
    { url: "https://example.com/.env" },
    { text: "see /etc/hosts" },
    { subject: "notes.txt" },
  ])("leaves values that are not paths alone: %j", (params) => {
    expect(findProtectedPath(params, spec, 0)).toBeUndefined();
  });
});

describe("rule 1b: long and deep paths, many params (fourth review)", () => {
  const long = `${work}/${"a".repeat(4100)}`;
  const decideAt = (risk: 0 | 2, params: Record<string, unknown>) =>
    decide(
      {
        manifest: {
          action: risk === 0 ? "fs.read" : "fs.write",
          risk,
          reversible: risk === 0,
          external: false,
          affects: ["data"],
          description: "Files.",
        },
        params,
        provenance: "user",
      },
      { protected_paths: spec },
    );

  it("never resolves a path over 4,096 bytes: denies the read, asks about the write", async () => {
    expect(await decideAt(0, { path: long })).toEqual({
      decision: "DENY",
      rule_id: "protected_path",
      reason:
        'Blocked: couldn\'t check every path in "path" (one is longer than 4,096 bytes), so it does not run.',
    });
    expect(await decideAt(2, { path: long })).toEqual({
      decision: "ASK",
      rule_id: "needs_review",
      reason:
        'Couldn\'t check every path in "path" (one is longer than 4,096 bytes), needs your review.',
    });
  });

  it("still denies a readable protected path next to an over-long one", async () => {
    expect((await decideAt(2, { paths: [long, ".env"] })).reason).toContain(
      "points at a .env file",
    );
  });

  it("follows a link more than 40 directories up (the walk used to stop at 40 parents)", () => {
    const deep = `sub/cache/${"x/".repeat(45)}f.json`;
    expect(hit({ path: deep })).toBe("Consent Layer's state directory");
  });

  it("walks each param once, however many content keys there are", () => {
    const params: Record<string, string> = { path: ".env" };
    for (let i = 0; i < 1000; i++) {
      params[`c${i}_content`] = "x";
      params[`k${i}`] = "x";
    }
    const start = performance.now();
    expect(hit(params)).toBe("a .env file");
    // It took 1.7 s; a few ms now (the limit leaves room for a busy machine).
    expect(performance.now() - start).toBeLessThan(500);
  });
});
