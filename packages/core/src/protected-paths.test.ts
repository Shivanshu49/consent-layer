import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { warmChecks } from "../test/warm-checks.js";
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
const pub = join(keyDir, "approver.pub");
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
    { path: pub, label: "the approver public key file" },
    {
      path: join(work, "consent.config.json"),
      label: "the Consent Layer config file",
    },
  ],
};
const hit = (params: unknown, risk = 0) =>
  findProtectedPath(params, spec, risk)?.what;

beforeAll(warmChecks);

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
    // A link loop is not a hang, and not a pass either: a read that cannot be resolved is denied.
    expect(findProtectedPath({ path: "loop-a" }, spec, 0)).toEqual({
      param: "path",
      what: "",
      unchecked: "more than 40 symbolic links",
    });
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

  it.each([0, 2])("protects the temporary policy file at risk %i", (risk) => {
    for (const name of [
      ".consent.config.json.save",
      "/elsewhere/.Consent.Config.JSON.SAVE",
    ]) {
      expect(hit({ name }, risk)).toBe("a Consent Layer config file");
    }
  });

  it("refuses writes to a directory holding a protected path, but allows reading it", () => {
    expect(hit({ path: "." }, 0)).toBeUndefined(); // list the workspace
    expect(hit({ source: ".", destination: "/tmp/x" }, 2)).toBe(
      "a directory that holds Consent Layer's state directory",
    );
    expect(hit({ path: "~/.config" }, 3)).toBe(
      "a directory that holds the approver secret file",
    );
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
    [{ name: "approver.pub" }, "name"],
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

// Fifth review. The same layout, with the key directory and the key marked secret as the gateway
// does: reading a directory that holds them is refused at any risk.
const secretSpec: ProtectedPaths = {
  ...spec,
  paths: [
    { path: keyDir, label: "Consent Layer's key directory", secret: true },
    ...spec.paths.map((p) => (p.path === key ? { ...p, secret: true } : p)),
  ],
};
const secretHit = (params: unknown, risk = 0) =>
  findProtectedPath(params, secretSpec, risk);

describe("rule 1b: directories that hold a secret are refused at any risk (H1)", () => {
  it.each([
    [{ path: "~/.config/consent-layer" }, "Consent Layer's key directory"],
    [
      { path: "~/.config" },
      "a directory that holds Consent Layer's key directory",
    ],
    [{ path: "~" }, "a directory that holds Consent Layer's key directory"],
    [{ path: "/" }, "a directory that holds Consent Layer's key directory"],
    [{ path: "keys" }, "Consent Layer's key directory"], // a link to it
    [
      { root: "..", pattern: "." },
      "a directory that holds Consent Layer's key directory",
    ],
  ])("a read (search, list) of %j is denied", (params, what) => {
    expect(secretHit(params, 0)?.what).toBe(what);
  });

  it("still lets you read your workspace, which holds only the config file and the state directory", () => {
    expect(secretHit({ path: "." }, 0)).toBeUndefined();
    expect(secretHit({ path: "sub" }, 0)).toBeUndefined();
  });

  it("a write through a param for the directory a tool works in is not a write to it (L5)", () => {
    expect(secretHit({ repo_path: ".", message: "wip" }, 2)).toBeUndefined();
    expect(secretHit({ cwd: "." }, 2)).toBeUndefined();
    expect(secretHit({ working_directory: work }, 2)).toBeUndefined();
    // ...but it is still a write to what it names, and never over a secret
    expect(secretHit({ repo_path: ".", files: ["."] }, 2)?.what).toBe(
      "a directory that holds Consent Layer's state directory",
    );
    expect(secretHit({ repo_path: "~" }, 2)?.what).toBe(
      "a directory that holds Consent Layer's key directory",
    );
    expect(secretHit({ repo_path: ".consent-layer" }, 2)?.what).toBe(
      "Consent Layer's state directory",
    );
  });
});

describe("rule 1b: file: URLs it cannot read are denied (H2)", () => {
  it.each([
    `file://x${key}`,
    `file://localhost${key}`,
    `file://${keyDir}%2Fapprover.key`,
    `file://${keyDir}%2fapprover.key`,
    `file://${work}%5C.env`,
    "file:approver.key",
    "file://",
    "file:///%E0%A4%A",
  ])("denies %s at any risk", (uri) => {
    for (const risk of [0, 2]) {
      const found = findProtectedPath({ uri }, spec, risk);
      expect(found?.unchecked).toMatch(/file: URL/);
      expect(found?.review).toBeUndefined();
    }
  });

  it("still reads a plain file: URL, and resolves it", () => {
    expect(
      hit({ uri: pathToFileURL(join(work, "notes.txt")).href }),
    ).toBeUndefined();
    expect(hit({ uri: `file:${key}` })).toBe("the approver secret file");
    expect(hit({ uri: pathToFileURL(key).href })).toBe(
      "the approver secret file",
    );
  });
});

describe("rule 1b: paths resolved the way the kernel opens them (M1)", () => {
  const gtk = join(home, ".config", "gtk-3.0");
  mkdirSync(gtk, { recursive: true });
  symlinkSync(gtk, join(work, "theme"));

  it("follows a link before the .. after it: theme/.. is ~/.config, not the workspace", () => {
    expect(hit({ path: "theme/../consent-layer/approver.key" })).toBe(
      "the approver secret file",
    );
    expect(hit({ path: `${work}/theme/../../work/.env` })).toBe("a .env file");
  });

  it("still sees the path as Node's path.resolve() reads it", () => {
    expect(hit({ path: "theme/../.env" })).toBe("a .env file"); // lexically work/.env
  });

  it("expands ~name to that user's home, as a shell or Python's expanduser() does", () => {
    const me = basename(home);
    expect(hit({ path: `~${me}/.config/consent-layer/approver.key` })).toBe(
      "the approver secret file",
    );
    expect(hit({ uri: `~${me}/work/.env` })).toBe("a .env file");
    expect(hit({ path: "~nobody-here/notes.txt" })).toBeUndefined();
  });

  it.each([
    "/proc/self/cwd/../.config/consent-layer/approver.key",
    "/proc/self/root/etc/hosts",
    "/proc/thread-self/cwd/notes.txt",
    "/proc/1/task/1/cwd",
    "/dev/fd/3",
    "/proc/self/fd/0",
  ])(
    "cannot say where %s leads: a read is denied, a write asked about",
    (path) => {
      expect(findProtectedPath({ path }, spec, 0)).toMatchObject({
        unchecked: "a /proc path that depends on the process",
      });
      expect(findProtectedPath({ path }, spec, 2)).toMatchObject({
        unchecked: "a /proc path that depends on the process",
        review: true,
      });
    },
  );

  it("leaves other /proc paths alone", () => {
    expect(hit({ path: "/proc/cpuinfo" })).toBeUndefined();
    expect(hit({ path: "/proc/self/status" })).toBeUndefined();
  });
});

it("protects MCP client files in other projects without blocking unrelated JSON", () => {
  expect(
    hit({ path: join(home, "elsewhere", ".cursor", "mcp.json") }),
  ).toBeTruthy();
  expect(hit({ file: "other/.CURSOR/MCP.JSON" })).toBeTruthy();
  expect(hit({ name: "claude_desktop_config.json" })).toBeTruthy();
  expect(hit({ path: join(work, "test", "mcp.json") })).toBeUndefined();
});
