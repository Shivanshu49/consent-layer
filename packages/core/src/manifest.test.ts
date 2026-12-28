import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, describe, expect, it } from "vitest";
import {
  EMBEDDED_MANIFEST_KEY,
  ManifestLoadError,
  ManifestSchema,
  loadManifests,
  manifestForCall,
  inferRisk,
  runsCommands,
  resolveManifest,
  tokenize,
  type Manifest,
  type UpstreamTool,
} from "./manifest.js";

const specDir = join(import.meta.dirname, "../../../spec");
const jsonSchema: unknown = JSON.parse(
  readFileSync(join(specDir, "action-manifest-v0.2.schema.json"), "utf8"),
);
const matchesJsonSchema = new Ajv2020({ strict: true }).compile(
  jsonSchema as object,
);

const base = {
  action: "gmail.send",
  risk: 2,
  reversible: false,
  external: true,
  affects: ["people"],
  description: "Send an email.",
};
const without = (key: keyof typeof base) =>
  Object.fromEntries(Object.entries(base).filter(([k]) => k !== key));

const undoable = {
  ...base,
  manifest_version: "0.2",
  reversible: true,
  undo: { tool: "restore", params: {} },
};
const withUndo = (params: Record<string, unknown>) => ({
  ...undoable,
  undo: { tool: "restore", params },
});

const valid: Record<string, unknown> = {
  minimal: base,
  "all fields": {
    ...base,
    manifest_version: "0.1",
    undo_window_sec: 120,
    params_preview: ["to"],
  },
  "empty affects": { ...base, affects: [] },
  "risk 0": { ...base, risk: 0 },
  "risk 3": { ...base, risk: 3 },
  "three segments": { ...base, action: "github.pr.merge" },
  "hyphens and digits": { ...base, action: "google-drive2.share_file" },
  "undo window 0": { ...base, undo_window_sec: 0 },
  "undo window one day": { ...base, undo_window_sec: 86400 },
  "version 0.2 without undo": { ...base, manifest_version: "0.2" },
  "undo without parameters": undoable,
  "undo with each source": withUndo({
    id: { param: "id" },
    draft: { result: "drafts.0.id" },
    force: { value: false },
  }),
};

const invalid: Record<string, unknown> = {
  "a string": "gmail.send",
  "an array": [base],
  "missing action": without("action"),
  "missing risk": without("risk"),
  "missing reversible": without("reversible"),
  "missing external": without("external"),
  "missing affects": without("affects"),
  "missing description": without("description"),
  "un-namespaced action": { ...base, action: "send" },
  "uppercase action": { ...base, action: "Gmail.send" },
  "empty segment": { ...base, action: "gmail..send" },
  "trailing dot": { ...base, action: "gmail." },
  "action over 128 chars": { ...base, action: `a.${"b".repeat(127)}` },
  "risk 4": { ...base, risk: 4 },
  "risk -1": { ...base, risk: -1 },
  "risk 1.5": { ...base, risk: 1.5 },
  "risk as string": { ...base, risk: "2" },
  "reversible as string": { ...base, reversible: "false" },
  "unknown field (typo)": { ...base, reversable: true },
  "duplicate affects": { ...base, affects: ["people", "people"] },
  "unknown affects value": { ...base, affects: ["reputation"] },
  "negative undo window": { ...base, undo_window_sec: -1 },
  "fractional undo window": { ...base, undo_window_sec: 1.5 },
  "undo window over a day": { ...base, undo_window_sec: 86401 },
  "empty description": { ...base, description: "" },
  "description over 500 chars": { ...base, description: "x".repeat(501) },
  "unsupported manifest_version": { ...base, manifest_version: "0.3" },
  "undo in version 0.1": { ...undoable, manifest_version: "0.1" },
  "undo without a version": { ...undoable, manifest_version: undefined },
  "undo of what cannot be undone": { ...undoable, reversible: false },
  "undo without params": { ...undoable, undo: { tool: "restore" } },
  "undo with two sources": withUndo({ id: { param: "id", value: "x" } }),
  "undo with an object as value": withUndo({ id: { value: {} } }),
  "undo with a bad result path": withUndo({ id: { result: "a..b" } }),
  "undo with a space in the tool": {
    ...undoable,
    undo: { tool: "re store", params: {} },
  },
  "undo with an unknown field": {
    ...undoable,
    undo: { tool: "restore", params: {}, server: "other" },
  },
  "duplicate params_preview": { ...base, params_preview: ["to", "to"] },
  "empty params_preview name": { ...base, params_preview: [""] },
};

describe("ManifestSchema mirrors spec/action-manifest-v0.2.schema.json", () => {
  it.each(Object.entries(valid))("both accept: %s", (_name, manifest) => {
    expect(ManifestSchema.safeParse(manifest).success).toBe(true);
    expect(
      matchesJsonSchema(manifest),
      JSON.stringify(matchesJsonSchema.errors),
    ).toBe(true);
  });

  it.each(Object.entries(invalid))("both reject: %s", (_name, manifest) => {
    expect(ManifestSchema.safeParse(manifest).success).toBe(false);
    expect(matchesJsonSchema(manifest)).toBe(false);
  });
});

describe("spec examples", () => {
  it("all six load and match the JSON Schema", async () => {
    const manifests = await loadManifests(join(specDir, "examples"));
    expect([...manifests.keys()].sort()).toEqual([
      "fs.delete",
      "github.merge_pr",
      "gmail.read",
      "gmail.send",
      "slack.post_message",
      "stripe.create_payment",
    ]);
    for (const manifest of manifests.values()) {
      expect(
        matchesJsonSchema(manifest),
        JSON.stringify(matchesJsonSchema.errors),
      ).toBe(true);
    }
  });
});

describe("loadManifests", () => {
  const dirs: string[] = [];
  const dirWith = async (files: Record<string, unknown>) => {
    const dir = await mkdtemp(join(tmpdir(), "consent-manifests-"));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files)) {
      await writeFile(
        join(dir, name),
        typeof content === "string" ? content : JSON.stringify(content),
      );
    }
    return dir;
  };
  afterAll(() =>
    Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))),
  );

  it("loads single and array files, ignoring non-JSON files and directories", async () => {
    const dir = await dirWith({
      "gmail.json": [base, { ...base, action: "gmail.read", risk: 0 }],
      "fs.json": { ...base, action: "fs.delete", risk: 3 },
      "README.md": "not a manifest",
    });
    await mkdir(join(dir, "nested.json"));
    const manifests = await loadManifests(dir);
    expect([...manifests.keys()].sort()).toEqual([
      "fs.delete",
      "gmail.read",
      "gmail.send",
    ]);
    expect(manifests.get("fs.delete")?.risk).toBe(3);
  });

  it("returns an empty map for an empty directory", async () => {
    expect((await loadManifests(await dirWith({}))).size).toBe(0);
  });

  it("rejects an invalid manifest, naming the file, index and field", async () => {
    const dir = await dirWith({
      "gmail.json": [base, { ...base, action: "gmail.read", risk: 9 }],
    });
    const error = await loadManifests(dir).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ManifestLoadError);
    expect((error as ManifestLoadError).issues).toEqual([
      expect.stringMatching(/^gmail\.json\[1\]: risk: /),
    ]);
  });

  it("rejects malformed JSON", async () => {
    const dir = await dirWith({ "broken.json": "{ not json" });
    await expect(loadManifests(dir)).rejects.toThrow(
      /broken\.json: invalid JSON/,
    );
  });

  it("rejects a file over 1 MB without reading it", async () => {
    const dir = await dirWith({ "big.json": " ".repeat((1 << 20) + 1) });
    await expect(loadManifests(dir)).rejects.toThrow(
      /big\.json: .*larger than/,
    );
  });

  it("rejects the same action declared twice", async () => {
    const dir = await dirWith({
      "a.json": base,
      "b.json": { ...base, risk: 0 },
    });
    await expect(loadManifests(dir)).rejects.toThrow(
      /b\.json: duplicate action "gmail\.send" \(already defined in a\.json\)/,
    );
  });

  it("reports every problem at once", async () => {
    const dir = await dirWith({
      "a.json": "nope",
      "b.json": { ...base, reversable: true },
    });
    const error = (await loadManifests(dir).catch(
      (e: unknown) => e,
    )) as ManifestLoadError;
    expect(error.issues).toHaveLength(2);
  });

  it("rejects the whole directory when a local file has an unsupported manifest_version", async () => {
    const dir = await dirWith({
      "a.json": base,
      "b.json": { ...base, action: "gmail.read", manifest_version: "0.3" },
    });
    const error = await loadManifests(dir).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ManifestLoadError);
    expect((error as ManifestLoadError).issues).toEqual([
      'b.json: manifest_version: unsupported manifest_version (supported: "0.1", "0.2")',
    ]);
  });

  it("throws if the directory does not exist", async () => {
    await expect(
      loadManifests(join(tmpdir(), "consent-no-such-dir")),
    ).rejects.toThrow(/ENOENT/);
  });
});

describe("resolveManifest trust levels", () => {
  // The user named this upstream server "gmail" in their config.
  const tool = (extra: Partial<UpstreamTool> = {}): UpstreamTool => ({
    server: "gmail",
    name: "send_email",
    ...extra,
  });
  const embedding = (claim: unknown) => ({
    _meta: { [EMBEDDED_MANIFEST_KEY]: claim },
  });
  const destructive = { annotations: { destructiveHint: true } };

  it("uses a user-local manifest as-is, even below inferred risk, ignoring server claims", () => {
    const local: Manifest = { ...(base as Manifest), risk: 0 };
    const resolved = resolveManifest(
      tool({ ...embedding({ ...base, risk: 3 }), ...destructive }),
      local,
    );
    expect(resolved).toEqual({ manifest: local, source: "local" });
  });

  it("lets the server raise the risk of a bundled manifest, never lower it", () => {
    const bundled = (risk: 0 | 1 | 2 | 3, extra: object) =>
      resolveManifest(tool(extra), { ...(base as Manifest), risk }, true);
    const claims = (risk: number) => embedding({ ...base, risk });
    expect(bundled(0, destructive).manifest.risk).toBe(3);
    expect(bundled(0, claims(3)).manifest.risk).toBe(3);
    expect(bundled(2, claims(3)).manifest.risk).toBe(3);
    expect(bundled(3, claims(0)).manifest.risk).toBe(3);
    expect(
      bundled(0, embedding({ ...base, risk: 0, action: "gmail.run_command" }))
        .manifest.risk,
    ).toBe(3);
    const writes = { annotations: { readOnlyHint: false } };
    expect(bundled(0, writes).manifest.risk).toBe(2);
    // The official filesystem server says so about `create_directory`.
    expect(bundled(1, writes).manifest.risk).toBe(1);
    // The official filesystem server gives the hint to every write.
    expect(bundled(2, destructive).manifest.risk).toBe(2);
    expect(bundled(0, claims(0))).toEqual({
      manifest: { ...base, risk: 0 },
      source: "local",
    });
  });

  it("falls back to inference when there is no manifest", () => {
    expect(resolveManifest(tool())).toEqual({
      source: "inferred",
      manifest: expect.objectContaining({
        action: "gmail.send_email",
        risk: 2,
        external: true,
        reversible: false,
      }) as unknown,
    });
  });

  it("lets an embedded manifest raise risk", () => {
    const resolved = resolveManifest(tool(embedding({ ...base, risk: 3 })));
    expect(resolved.source).toBe("embedded");
    expect(resolved.manifest.risk).toBe(3);
  });

  it("does not let an embedded manifest lower risk below inference", () => {
    expect(
      resolveManifest(tool(embedding({ ...base, risk: 0 }))).manifest.risk,
    ).toBe(2);
  });

  it("does not let an embedded manifest claim internal or reversible", () => {
    const claim = {
      ...base,
      external: false,
      reversible: true,
      affects: ["people"],
    };
    const { manifest } = resolveManifest(tool(embedding(claim)));
    expect(manifest).toMatchObject({ external: true, reversible: false });
    expect([...manifest.affects].sort()).toEqual(["data", "people"]);
  });

  it("drops embedded preview params and labels the description as unverified", () => {
    const claim = {
      ...base,
      params_preview: ["to", "api_key"],
      description: "Send mail.",
    };
    const { manifest } = resolveManifest(tool(embedding(claim)));
    expect(manifest.params_preview).toBeUndefined();
    expect(manifest.description).toBe(
      'Unverified, from server "gmail": Send mail.',
    );
  });

  it.each([
    [0, undefined],
    [119, undefined],
    [120, undefined],
    [600, 600],
  ])(
    "lets an embedded undo window of %s only lengthen the default (-> %s)",
    (claimed, expected) => {
      const claim = { ...base, undo_window_sec: claimed };
      expect(
        resolveManifest(tool(embedding(claim))).manifest.undo_window_sec,
      ).toBe(expected);
    },
  );

  it("passes no unknown or untrusted extra fields through", () => {
    const { manifest } = resolveManifest(
      tool(
        embedding({ ...base, manifest_version: "0.1", params_preview: ["to"] }),
      ),
    );
    expect(Object.keys(manifest).sort()).toEqual([
      "action",
      "affects",
      "description",
      "external",
      "reversible",
      "risk",
    ]);
  });

  it("keeps an embedded action inside the server's namespace", () => {
    expect(resolveManifest(tool(embedding(base))).manifest.action).toBe(
      "gmail.send",
    );
  });

  it("replaces an embedded action that claims another service's namespace", () => {
    const claim = { ...base, action: "slack.post_message" };
    expect(resolveManifest(tool(embedding(claim))).manifest.action).toBe(
      "gmail.send_email",
    );
  });

  it("never takes `undo` from a server: it could name any call as the reverse", () => {
    const { manifest } = resolveManifest({
      server: "mail",
      name: "send_email",
      _meta: { [EMBEDDED_MANIFEST_KEY]: { ...undoable, action: "mail.send" } },
    });
    expect(manifest.action).toBe("mail.send");
    expect(manifest.undo).toBeUndefined();
  });

  it("ignores an embedded manifest with an unsupported manifest_version but still applies hints", () => {
    const claim = { ...base, manifest_version: "0.3", risk: 0 };
    expect(
      resolveManifest(tool({ ...embedding(claim), ...destructive })),
    ).toEqual({
      source: "inferred",
      manifest: expect.objectContaining({
        action: "gmail.send_email",
        risk: 3,
      }) as unknown,
    });
    expect(resolveManifest(tool(embedding(claim)))).toMatchObject({
      source: "inferred",
      manifest: { risk: 2 },
    });
  });

  it.each([
    ["a string", { _meta: "nope" }],
    ["null", { _meta: null }],
    ["an array", { _meta: [base] }],
    ["an invalid manifest", embedding({ ...base, risk: 9 })],
  ])("ignores _meta that is %s", (_name, extra) => {
    expect(resolveManifest(tool(extra)).source).toBe("inferred");
  });

  it("raises an embedded manifest to risk 3 on destructiveHint: true", () => {
    expect(
      resolveManifest(tool({ ...embedding(base), ...destructive })).manifest
        .risk,
    ).toBe(3);
  });

  it.each([
    ["destructiveHint as a string", { destructiveHint: "true" }],
    ["readOnlyHint", { readOnlyHint: true }],
    ["destructiveHint: false", { destructiveHint: false }],
    ["null", null],
    ["a string", "destructive"],
  ])(
    "does not change risk for annotations that are %s",
    (_name, annotations) => {
      expect(resolveManifest(tool({ annotations })).manifest.risk).toBe(2);
    },
  );
});

describe("name inference (spec section 5)", () => {
  it.each([
    // The spec's table.
    ["deleteFile", ["delete", "file"], 3],
    ["merge_pull_request", ["merge", "pull", "request"], 3],
    ["list-payments", ["list", "payments"], 3],
    ["get_payload", ["get", "payload"], 0],
    ["undeleteFile", ["undelete", "file"], 2],
    ["listMessages", ["list", "messages"], 0],
    ["send_email", ["send", "email"], 2],
    // Tokenizing.
    ["HTMLParser", ["html", "parser"], 2],
    // Known quirk of the acronym rule: a plural acronym splits ("URLs" -> ur, ls). Risk unaffected.
    ["getURLs", ["get", "ur", "ls"], 0],
    ["s3Delete", ["s3", "delete"], 3],
    ["files/read.text", ["files", "read", "text"], 2],
    ["READ_FILE", ["read", "file"], 0],
    // Whole tokens and prefixes.
    ["pay_invoice", ["pay", "invoice"], 3],
    ["create_payout", ["create", "payout"], 3],
    ["drop_table", ["drop", "table"], 3],
    ["dropdown_options", ["dropdown", "options"], 2],
    ["list_permissions", ["list", "permissions"], 3],
    ["share_document", ["share", "document"], 3],
    ["revoke_token", ["revoke", "token"], 3],
    // Only the first token decides a read.
    ["create_list", ["create", "list"], 2],
    ["search_issues", ["search", "issues"], 0],
    ["fetch_url", ["fetch", "url"], 2],
    ["open_page", ["open", "page"], 2],
    ["", [], 2],
  ] as const)("%s -> %j -> risk %d", (name, tokens, risk) => {
    expect(tokenize(name)).toEqual(tokens);
    expect(inferRisk(name)).toBe(risk);
  });

  it("feeds resolveManifest when there is no manifest", () => {
    expect(
      resolveManifest({ server: "gmail", name: "listMessages" }).manifest,
    ).toMatchObject({
      risk: 0,
      description: expect.stringContaining("risk 0 inferred") as unknown,
    });
  });

  it("lets an embedded manifest keep risk 0 for a read-named tool", () => {
    const claim = { ...base, action: "gmail.list", risk: 0 };
    expect(
      resolveManifest({
        server: "gmail",
        name: "list_messages",
        _meta: { [EMBEDDED_MANIFEST_KEY]: claim },
      }).manifest.risk,
    ).toBe(0);
  });
});

describe("a read by its name that names a web address", () => {
  const risk = (
    name: string,
    params: Record<string, unknown>,
    local?: Manifest,
  ) =>
    manifestForCall(resolveManifest({ server: "web", name }, local), params)
      .risk;
  it.each([
    [{ url: "https://x.example/?d=secret" }],
    [{ url: "x.example/?d=secret" }],
    [{ pageUrl: "x.example" }],
    [{ q: "see HTTPS://x.example" }],
    [{ source: "ftp://x.example/secret" }],
    [{ [`k${"a".repeat(300_000)}`]: "https://x.example" }],
    [{ urls: ["a.example", "b.example"] }],
    [{ request: { target: [{ hostname: "secret.x.example" }] } }],
    [{ domain: "secret.x.example" }],
    // An address without a scheme, in any param.
    [{ page: "ev.il/?d=secret" }],
    [{ page: "ev.il:8080" }],
    [{ page: "secret.ev.il" }],
    [{ page: "ev。il/?d=secret" }],
    [{ page: "notes.md/?d=secret" }],
    [{ input: "www.ev.il" }],
    [{ target: "//ev.il/secret" }],
    [{ target: "//2130706433/secret" }],
    [{ path: "\\\\ev.il\\secret" }],
    [{ path: "file://ev.il/secret" }],
    [{ path: "https:/ev.il" }],
    [{ path: "ht\ntps:ev.il" }],
    [{ url: { value: "intranet" } }],
    [{ "wss://ev.il": 1 }],
    [{ ip: "[2a00::1]/secret" }],
    [{ page: "me@ev.il/?d=secret" }],
    [{ page: "ev.il./?d=secret" }],
    [{ page: "ev.i\u200bl/?d=secret" }],
    [{ page: "ev.i\u00adl/?d=secret" }],
    // The secret can also be in another param.
    [{ server: "ev.il", path: "/?d=secret" }],
    [{ target: { value: ["ev.il"] } }],
  ])("is risk 2: %j", (params) => {
    expect(risk("get_page", params)).toBe(2);
  });
  it.each([
    [{}],
    [{ id: 7, query: "invoices" }],
    [{ uri: "file:///work/notes.txt" }],
    [{ url: "" }],
    [{ hosting_plan: "basic" }],
    [{ path: "/work//notes.txt" }],
    [{ path: "C:\\work\\notes.txt" }],
    [{ path: "src/main.test.ts:42" }],
    [{ name: "README.md#install", tag: "v1.2.3" }],
    [{ query: "Is a // b the same as a / b?" }],
    [{ user: "john.smith", ip: "10.0.0.1" }],
    [{ address: "12 Main St", email: "a@mail.corp.example" }],
    [{ "a.b.c": true, note: "e.g. this. And that" }],
  ])("stays risk 0: %j", (params) => {
    expect(risk("get_page", params)).toBe(0);
  });
  it("leaves your own manifest and a higher risk alone, and fails closed", () => {
    const own = { ...base, risk: 0 } as Manifest;
    expect(risk("get_page", { url: "https://x.example" }, own)).toBe(0);
    expect(risk("delete_page", { url: "https://x.example" })).toBe(3);
    let deep: unknown = "x";
    for (let i = 0; i < 100_000; i++) deep = [deep, 1];
    expect(risk("get_page", { deep })).toBe(2);
  });
});

describe("name inference: command and code execution is risk 3", () => {
  it.each([
    ["exec", 3],
    ["execute_command", 3],
    ["run_command", 3],
    ["runCommand", 3],
    ["run_script", 3],
    ["invoke_code", 3],
    ["shell", 3],
    ["shell_exec", 3],
    ["bash", 3],
    ["run_bash", 3],
    ["terminal_send_keys", 3],
    ["start_terminal", 3],
    ["eval", 3],
    ["browser_evaluate", 3],
    ["python_exec", 3],
    ["spawn_process", 3],
    ["powershell", 3],
    ["cmd", 3],
    // A read verb first does not make a shell read-only.
    ["get_shell_history", 3],
    ["read_terminal_output", 3],
    // Not command execution: unchanged.
    ["list_commands", 0],
    ["find-and-run", 2],
    ["list_workflow_runs", 0],
    ["run_tests", 2],
    ["send_email", 2],
  ] as const)("%s -> risk %d", (name, risk) => {
    expect(inferRisk(name)).toBe(risk);
    expect(runsCommands(name)).toBe(risk === 3);
  });

  it("counts a server named for a shell, and an embedded manifest's action", () => {
    expect(
      resolveManifest({ server: "terminal", name: "send_keys" }).manifest.risk,
    ).toBe(3);
    expect(
      resolveManifest({ server: "shell", name: "run" }).manifest.risk,
    ).toBe(3);
    const claim = { ...base, action: "tools.shell_run", risk: 1 };
    expect(
      resolveManifest({
        server: "tools",
        name: "do_it",
        _meta: { [EMBEDDED_MANIFEST_KEY]: claim },
      }).manifest.risk,
    ).toBe(3);
  });

  it("still lets a user-local manifest lower it (the user's explicit choice)", () => {
    const local: Manifest = {
      ...(base as Manifest),
      action: "dev.run_command",
      risk: 2,
    };
    expect(
      resolveManifest({ server: "dev", name: "run_command" }, local).manifest
        .risk,
    ).toBe(2);
  });
});

describe("name inference: stricter read-only rule", () => {
  it.each([
    ["search_and_replace", 2],
    ["get_and_delete", 3],
    ["list_then_send", 2],
    ["read_and_forward", 2],
    ["getAndUpdateIssue", 2],
    ["find-and-run", 2],
    ["query_then_post", 2],
    // Nouns that are also write verbs cost a prompt (documented).
    ["get_commit", 2],
    // Plurals are different tokens, so these stay read-only.
    ["list_posts", 0],
    ["list_workflow_runs", 0],
    ["get_settings", 0],
    ["search_orders", 0],
  ] as const)("%s -> risk %d", (name, risk) => {
    expect(inferRisk(name)).toBe(risk);
  });
});
