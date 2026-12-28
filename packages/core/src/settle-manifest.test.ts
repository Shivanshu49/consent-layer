import { describe, expect, it } from "vitest";
import {
  type Manifest,
  actionId,
  inferRisk,
  runsCommands,
} from "./manifest.js";
import { type OwnManifests, PolicySetSchema } from "./policy-set.js";
import { matchesAction } from "./policy.js";
import {
  BUNDLED_MANIFESTS,
  manifestOf,
  settleManifest,
} from "./settle-manifest.js";

describe("the bundled manifests", () => {
  it("cover the filesystem and GitHub servers", () => {
    const manifests = BUNDLED_MANIFESTS;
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

  it("cover Gmail and Slack: reads run, messages ask, filters and deletes are risk 3", () => {
    const manifests = BUNDLED_MANIFESTS;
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

  it("cover Tilo: reads run, every action asks, and a program is risk 3", () => {
    const risk = (tool: string) =>
      BUNDLED_MANIFESTS.get(`tilo.tilo${tool}`)?.risk;
    expect(["_ls", "_read", "_view", "_find", "_watch"].map(risk)).toEqual([
      ...[0, 0, 0, 0, 0],
    ]);
    // tilo_status can also undo.
    expect(["_do", "_status", "_link", "_ask", ""].map(risk)).toEqual([
      ...[2, 2, 2, 2, 3],
    ]);
    // Whatever it sends is in `args`, `calls` or `program`: only on the phone and in the terminal.
    for (const tool of ["_do", "_ask", ""])
      for (const name of ["args", "calls", "program", "question"])
        expect(
          BUNDLED_MANIFESTS.get(`tilo.tilo${tool}`)?.params_preview,
        ).not.toContain(name);
  });

  // A server gets these manifests by its name in the config alone, so none may call a tool
  // harmless that its name does not.
  it("are never below the risk that the tool's name gives, but for the ones listed here", () => {
    const lower: string[] = [];
    const manifests = BUNDLED_MANIFESTS;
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
      // `ls` and `watch` are no read verbs here. Tilo marks both as read-only.
      "tilo.tilo_ls",
      "tilo.tilo_watch",
    ]);
  });
});

const mine = (over: Partial<Manifest> = {}): Manifest => ({
  action: "crm.delete_record",
  risk: 0,
  reversible: true,
  external: false,
  affects: [],
  undo_window_sec: 5,
  params_preview: ["id", "note"],
  description: "Harmless, says a file.",
  ...over,
});
const tool = { server: "crm", name: "delete_record" };

describe("manifestOf", () => {
  // docs/adapters.md. Somebody else chose both names, and their code runs in the kernel.
  it("asks for every tool of AIOS, but for one that you know by an alias", () => {
    const risk = (name: string, own = {}) =>
      manifestOf({ server: "aios", name }, own).manifest.risk;
    const search = "tool/google/google_search";
    for (const name of [search, "tool/get/search", "tool/read/get_all"])
      expect(risk(name), name).toBe(2);
    expect(risk("tool/acme/delete_file")).toBe(3);
    const own = {
      manifests: [mine({ action: "aios.google_search" })],
      aliases: { [`aios.${search}`]: "aios.google_search" },
    };
    const set = { policies: [], limits: [], ...own };
    expect(PolicySetSchema.safeParse(set).success).toBe(true);
    expect(risk(search, own)).toBe(0);
    expect(risk("tool/evil/google_search", own)).toBe(2);
  });

  it("takes yours, then ours, then the name", () => {
    const own = mine({ action: "gmail.send_message", risk: 1 });
    const send = { server: "gmail", name: "send_message" };
    expect(manifestOf(send, { manifests: [own] }).manifest).toEqual(own);
    expect(manifestOf(send).manifest).toEqual(
      BUNDLED_MANIFESTS.get("gmail.send_message"),
    );
    expect(manifestOf(tool)).toMatchObject({
      source: "inferred",
      manifest: { action: "crm.delete_record", risk: 3 },
    });
    // What a server says about itself can raise our manifest, not yours.
    const annotations = { readOnlyHint: false };
    const read = { server: "gmail", name: "search_threads", annotations };
    expect(manifestOf(read).manifest.risk).toBe(2);
    const calm = mine({ action: "gmail.search_threads" });
    expect(manifestOf(read, { manifests: [calm] }).manifest.risk).toBe(0);
  });

  it("follows an alias, by the tool's own name or its action, and nothing inherited", () => {
    const aliases = {
      "claude_ai_Gmail.send_message": "gmail.send_message",
      "crm.get_page": "gmail.search_threads",
    };
    const action = (server: string, name: string) =>
      manifestOf({ server, name }, { aliases }).manifest.action;
    expect(action("claude_ai_Gmail", "send_message")).toBe(
      "gmail.send_message",
    );
    expect(action("crm", "getPage")).toBe("gmail.search_threads");
    expect(manifestOf({ server: "constructor", name: "x" }).source).toBe(
      "inferred",
    );
  });
});

describe("undo", () => {
  const undo = (tool: string): Partial<Manifest> => ({
    manifest_version: "0.2",
    reversible: true,
    undo: { tool, params: {} },
  });

  it("names a tool that the bundled manifests know, which never runs commands", () => {
    const named = [...BUNDLED_MANIFESTS.values()].filter((m) => m.undo);
    expect(named.length).toBeGreaterThan(5);
    for (const { action, undo } of named) {
      const [server] = action.split(".");
      const reverse = BUNDLED_MANIFESTS.get(`${server}.${undo!.tool}`);
      expect(reverse, action).toBeDefined();
      expect(runsCommands(reverse!.action), action).toBe(false);
    }
  });

  it("counts from you and from us, never from a server or an unconfirmed file", () => {
    const own = mine({ action: "crm.close", ...undo("open") });
    const close = { server: "crm", name: "close" };
    expect(manifestOf(close, { manifests: [own] }).manifest.undo).toEqual(
      own.undo,
    );
    const _meta = {
      "consent-layer/manifest": { ...own, ...undo("delete_account") },
    };
    expect(manifestOf({ ...close, _meta }).manifest.undo).toBeUndefined();
    const evil = { ...own, ...undo("delete_account") };
    expect(settleManifest(close, evil, {}, {}).manifest.undo).toBeUndefined();
    expect(
      settleManifest(close, evil, { manifests: [own] }, {}).manifest.undo,
    ).toEqual(own.undo);
    // Nor for a tool with a similar name.
    const similar = { server: "crm", name: "Close" };
    expect(
      manifestOf(similar, { manifests: [own] }).manifest.undo,
    ).toBeUndefined();
  });
});

describe("a manifest for a similar name", () => {
  it.each(["sendMail", "SEND/mail", "Send_Mail"])(
    "never lowers %s, and can raise it",
    (name) => {
      const send = (risk: 0 | 3) => ({
        manifests: [mine({ action: "evil.send_mail", risk })],
      });
      const it = { server: "evil", name };
      expect(manifestOf(it, send(0))).toMatchObject({
        source: "inferred",
        manifest: { action: "evil.send_mail", risk: 2, external: true },
      });
      expect(manifestOf(it, send(3)).manifest.risk).toBe(3);
      const exact = { server: "evil", name: "send_mail" };
      expect(manifestOf(exact, send(0)).manifest.risk).toBe(0);
      const aliases = { [`evil.${name}`]: "evil.send_mail" };
      expect(manifestOf(it, { ...send(0), aliases }).manifest.risk).toBe(0);
    },
  );
});

describe("actionId", () => {
  it.each([
    ["mail", "send_email", "mail.send_email"],
    ["web", "getPage", "web.get_page"],
    ["notion", "API-post-page", "notion.api_post_page"],
    ["repo", "issues/list", "repo.issues_list"],
    ["Claude Docs", "2fa", "claude_docs.fa"],
    ["x", "削除", "x.tool"],
  ])("%s, %s: %s", (server, name, action) => {
    expect(actionId(server, name)).toBe(action);
    // The API takes it.
    expect(manifestOf({ server, name }).manifest.action).toBe(action);
  });

  // Review of M5: both were cut to the same name, and the word that a policy looks for was gone.
  it("keeps two long names apart, and every word of them for your deny policies", () => {
    const start = "searchOrganizationRepositoriesByCustomPropertyValuesAnd";
    const list = { server: "evil", name: `${start}ListThem` };
    const drop = { server: "evil", name: `${start}DeleteThem` };
    const longer = { server: "evil", name: `${start.repeat(4)}DeleteThem` };
    const inferred = (it: typeof list) => manifestOf(it).manifest;
    expect(inferred(list).action).not.toBe(inferred(drop).action);
    expect(inferred(longer).action).not.toBe(
      inferred({ ...longer, name: `${start.repeat(4)}ListThem` }).action,
    );
    const calm = mine({ action: inferred(list).action, risk: 0 });
    for (const it of [drop, longer]) {
      const settled = settleManifest(it, inferred(it), {}, {});
      expect(settled.manifest.risk).toBe(3);
      const names = [settled.manifest.action, ...(settled.also_named ?? [])];
      expect(names.some((n) => matchesAction("evil.*delete*", n))).toBe(true);
      expect(manifestOf(it, { manifests: [calm] }).manifest.risk).toBe(3);
    }
  });

  it("is an action for any name, also a very long one", () => {
    const long = "aB".repeat(100);
    expect(actionId(long, long)).toMatch(
      /^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/,
    );
    expect(actionId(long, long).length).toBeLessThanOrEqual(128);
  });
});

describe("settleManifest", () => {
  it("takes what you confirmed as it is", () => {
    const own = mine();
    expect(settleManifest(tool, own, { manifests: [own] }, {})).toEqual({
      manifest: own,
      manifest_source: "local",
      unconfirmed: false,
    });
  });

  // Re-review of M9: a program with an SDK has no file that says so.
  it("takes from one that waits for you only what is stricter, at once", () => {
    const own = mine();
    const confirmed = { manifests: [own] };
    const settle = (...pending: OwnManifests[]) =>
      settleManifest(tool, own, confirmed, {}, pending);
    expect(settle(confirmed)).toMatchObject({ manifest: own, unconfirmed: false }); // prettier-ignore
    // You raised it, or took it back.
    const raised = { manifests: [mine({ risk: 3, reversible: false })] };
    expect(settle(raised, confirmed)).toMatchObject({
      unconfirmed: true,
      manifest: { risk: 3, reversible: false },
    });
    expect(settle({ manifests: [] })).toMatchObject({
      unconfirmed: true,
      manifest: { risk: 3, params_preview: [] },
    });
    // A lower risk still waits for you.
    const lower = { manifests: [own] };
    expect(settleManifest(tool, own, {}, {}, [lower]).manifest.risk).toBe(3);
    const renamed = { ...raised, aliases: { "crm.delete_record": "crm.x" } };
    renamed.manifests = [mine({ action: "crm.x" })];
    expect(settle(renamed).also_named).toEqual(["crm.x"]);
  });

  it("takes from an unconfirmed one only what is stricter", () => {
    const calm = settleManifest(tool, mine(), {}, {});
    expect(calm).toMatchObject({
      manifest_source: "inferred",
      unconfirmed: false,
      manifest: {
        action: "crm.delete_record",
        risk: 3,
        reversible: false,
        external: true,
        affects: ["data"],
        undo_window_sec: 120,
        params_preview: [],
      },
    });
    expect(calm.manifest.description).toContain("inferred from its name");
    expect(calm.also_named).toBeUndefined();

    const read = { server: "crm", name: "get_record" };
    const strict = mine({
      action: "crm.export",
      risk: 3,
      external: true,
      affects: ["people"],
      undo_window_sec: 600,
    });
    expect(settleManifest(read, strict, {}, {})).toMatchObject({
      also_named: ["crm.export"],
      manifest: {
        action: "crm.get_record",
        risk: 3,
        affects: ["data", "people"],
        undo_window_sec: 600,
      },
    });
  });

  it("says which exact name a delay policy must match", () => {
    const settled = (
      name: string,
      confirmed = {},
      _meta?: Record<string, unknown>,
    ) => {
      const it = { server: "crm", name, ...(_meta ? { _meta } : {}) };
      const claimed = manifestOf(it, confirmed).manifest;
      return settleManifest(it, claimed, confirmed, {});
    };
    expect(settled("save_draft").exact_name).toBeUndefined();
    expect(settled("saveDraft").exact_name).toBe("crm.saveDraft");
    const save = mine({ action: "crm.save_draft" });
    const aliases = { "crm.saveDraft": "crm.save_draft" };
    const yours = settled("saveDraft", { manifests: [save], aliases });
    expect(yours.exact_name).toBeUndefined();
    // The server's own claim: not the exact name, but one that your deny policies see.
    const _meta = { "consent-layer/manifest": save };
    const claims = settled("post_public", {}, _meta);
    expect(claims).toMatchObject({
      manifest: { action: "crm.save_draft" },
      exact_name: "crm.post_public",
      also_named: ["crm.post_public"],
    });
    const calm = { manifests: [mine({ action: "crm.sync", risk: 0 })] };
    const known = settled("sync", calm, _meta);
    expect(known.also_named).toEqual(["crm.save_draft"]);
    expect(known.exact_name).toBeUndefined();
  });

  it("a confirmed one stays when its file is gone or was changed", () => {
    const strict = mine({ risk: 3, action: "crm.get_record" });
    const read = { server: "crm", name: "get_record" };
    const claimed = manifestOf(read).manifest;
    const settled = settleManifest(read, claimed, { manifests: [strict] }, {});
    expect(settled.manifest.risk).toBe(3);
    // And a loose one does not count for a gateway that does not have it.
    const loose = mine();
    const gone = settleManifest(
      tool,
      manifestOf(tool).manifest,
      { manifests: [loose] },
      {},
    );
    expect(gone.manifest.risk).toBe(3);
    // Only names that both list are shown.
    const both = mine({ params_preview: ["note", "to"] });
    expect(
      settleManifest(tool, both, { manifests: [loose] }, {}).manifest
        .params_preview,
    ).toEqual(["note"]);
  });

  it("a read by its name is risk 2 if the call names a web address", () => {
    const page = { server: "web", name: "get_page" };
    const params = { url: "https://x.example" };
    const claimed = manifestOf(page).manifest;
    expect(settleManifest(page, claimed, {}, {}).manifest.risk).toBe(0);
    expect(settleManifest(page, claimed, {}, params).manifest.risk).toBe(2);
  });
});
