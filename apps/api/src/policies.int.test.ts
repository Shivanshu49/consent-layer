import {
  EMBEDDED_MANIFEST_KEY,
  type Manifest,
  type Policy,
  type PolicySet,
  type ProposeRequest,
  RevisionViewSchema,
  gatewayHash,
  manifestOf,
  policySetHash,
  toolHash,
} from "@consent-layer/core";
import { ulid } from "ulid";
import { pairPhone } from "../test/enrol.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DELAY_SENDS,
  GATEWAY,
  OTHER_GATEWAY,
  OWN,
  type TestApi,
  proposal,
  startTestApi,
} from "../test/harness.js";

let t: TestApi;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t.close());
beforeEach(() => t.reset());

const NO_EVIL: Policy = {
  id: "no-evil",
  effect: "deny",
  action: "gmail.send",
  when: [{ param: "to", op: "ends_with", value: "@evil.com" }],
};
const upload = async (set: PolicySet, gateway_id = GATEWAY) =>
  RevisionViewSchema.parse(
    (await t.call("POST", "/policies/revisions", { gateway_id, ...set })).body,
  );
const confirm = async (id: string, content_hash: string) =>
  t.user(
    "POST",
    `/policies/revisions/${id}/confirm`,
    await t.reviewed({ content_hash }),
  );
const effective = async () =>
  (await t.call("GET", "/policies/effective")).body as PolicySet & {
    confirmed_revision: string | null;
    pending_revisions: string[];
  };
const to = (address: string) => ({
  params: { to: address, subject: "Hi", body: "b" },
});

describe("revisions: only the approver confirms", () => {
  it("pages pending summaries and gateways by id and names the confirmed rules for review", async () => {
    const active = await upload({ policies: [], limits: [] });
    await confirm(active.id, active.content_hash);
    const pair = await Promise.all(
      [ulid(), ulid()].map((id) =>
        upload({ policies: [NO_EVIL], limits: [] }, id),
      ),
    );
    const { browser } = await pairPhone(t);
    const read = async (path: string) =>
      (await browser.fetch("GET", path)).body;
    const path = "/policies/revisions?status=pending&limit=1";
    for (const [url, expected] of [
      [path, pair.map((r) => r.id)],
      ["/gateways?limit=1", [GATEWAY, ...pair.map((r) => r.proposed_by)]],
    ] as const) {
      let page: string = url;
      for (const id of [...expected].sort().reverse()) {
        const rows = await read(page);
        expect(rows).toMatchObject([{ id }]);
        expect(rows).not.toHaveProperty("0.policies");
        page = `${url}&after=${id}`;
      }
      expect(await read(page)).toEqual([]);
    }
    expect(await read(`/policies/revisions/${pair[0]!.id}`)).toMatchObject({
      confirmed_revision: active.id,
    });
    expect((await browser.fetch("GET", "/gateways?limit=0")).status).toBe(400);
  });

  it("requires the terminal to name the revision or gateway it reviewed", async () => {
    const rev = await upload({ policies: [NO_EVIL], limits: [] });
    const other = { content_hash: "0".repeat(64) };
    for (const [path, body] of [
      [`/policies/revisions/${rev.id}/reject`, await t.reviewed(other)],
      [`/gateways/${GATEWAY}/confirm`, other],
      [`/gateways/${GATEWAY}/revoke`, other],
    ] as const) {
      expect((await t.user("POST", path)).status, path).toBe(400);
      expect((await t.user("POST", path, body)).status, path).toBe(409);
    }
    expect((await effective()).pending_revisions).toEqual([rev.id]);
    const gateways = (await t.user("GET", "/gateways")).body as Parameters<
      typeof gatewayHash
    >[0][];
    expect(gateways).toMatchObject([{ id: GATEWAY, confirmed: true }]);
    const content_hash = gatewayHash(gateways[0]!);
    t.clock.advance(1000);
    const held = await t.proposeRaw(to("review@example.com"));
    expect(
      (await t.user("POST", `/gateways/${GATEWAY}/revoke`, { content_hash }))
        .status,
    ).toBe(409);
    expect((await t.get(held.id)).status).toBe("pending_approval");
  });

  it("takes no answer to a change that was shown against other rules", async () => {
    const [first, second] = [
      await upload({ policies: [NO_EVIL], limits: [] }, OTHER_GATEWAY),
      await upload({ policies: [DELAY_SENDS], limits: [] }),
    ];
    // Shown on a page that stays open, while the other one is confirmed.
    const shown = await t.reviewed(first);
    expect((await confirm(second.id, second.content_hash)).status).toBe(200);
    for (const op of ["confirm", "reject"]) {
      const path = `/policies/revisions/${first.id}/${op}`;
      expect(await t.user("POST", path, shown)).toMatchObject({
        status: 409,
        body: {
          message: expect.stringMatching(/^The rules changed/) as string,
        },
      });
      expect(
        (await t.user("POST", path, { content_hash: first.content_hash }))
          .status,
      ).toBe(400);
    }
    expect((await effective()).confirmed_revision).toBe(second.id);
    expect((await confirm(first.id, first.content_hash)).status).toBe(200);
  });

  it("refuses confirming a revision or a gateway with a gateway token", async () => {
    const rev = await upload({ policies: [DELAY_SENDS], limits: [] });
    expect(rev.status).toBe("pending");
    const asGateway = await t.call(
      "POST",
      `/policies/revisions/${rev.id}/confirm`,
      { content_hash: rev.content_hash },
    );
    expect(asGateway.status).toBe(403);
    expect((await t.call("POST", `/gateways/${GATEWAY}/confirm`)).status).toBe(
      403,
    );
    expect((await t.call("GET", "/policies/revisions")).status).toBe(403);
    expect((await effective()).confirmed_revision).toBeNull();
  });

  it("confirms only the exact content reviewed", async () => {
    const rev = await upload({ policies: [DELAY_SENDS], limits: [] });
    const wrong = policySetHash({ policies: [], limits: [] });
    expect((await confirm(rev.id, wrong)).status).toBe(409);
    expect((await confirm(rev.id, rev.content_hash)).status).toBe(200);
    expect((await effective()).confirmed_revision).toBe(rev.id);
    // Confirming again is harmless.
    expect((await confirm(rev.id, rev.content_hash)).status).toBe(200);
  });

  it("shows the approver what confirming would change", async () => {
    await t.rules({ policies: [NO_EVIL], limits: [] });
    const rev = await upload({ policies: [DELAY_SENDS], limits: [] });
    const view = (await t.user("GET", `/policies/revisions/${rev.id}`))
      .body as {
      diff: {
        added_policies: { item: { id: string }; applies: string }[];
        removed_policies: { item: { id: string }; applies: string }[];
      };
    };
    expect(view.diff.added_policies.map((c) => [c.item.id, c.applies])).toEqual(
      [["undo-sends", "on_confirm"]],
    );
    expect(
      view.diff.removed_policies.map((c) => [c.item.id, c.applies]),
    ).toEqual([["no-evil", "on_confirm"]]);
  });

  it("cannot confirm a revision a newer one replaced; going back to the confirmed content withdraws the pending one", async () => {
    await t.rules({ policies: [NO_EVIL], limits: [] });
    const older = await upload({ policies: [], limits: [] });
    const newer = await upload({ policies: [DELAY_SENDS], limits: [] });
    expect((await confirm(older.id, older.content_hash)).status).toBe(409);
    const back = await upload({ policies: [NO_EVIL], limits: [] });
    expect(back.status).toBe("confirmed");
    expect((await effective()).pending_revisions).toEqual([]);
    expect((await confirm(newer.id, newer.content_hash)).status).toBe(409);
  });
});

describe("no upload can undo another gateway's pending tightening", () => {
  it("keeps the user's pending deny when another gateway id uploads the confirmed content, or anything else", async () => {
    await t.rules({ policies: [DELAY_SENDS], limits: [] });
    // The user's gateway adds a deny: pending, applied at once.
    await upload({ policies: [DELAY_SENDS, NO_EVIL], limits: [] });
    const forger = ulid();
    const back = await upload({ policies: [DELAY_SENDS], limits: [] }, forger);
    expect(back.status).toBe("confirmed"); // nothing new stored for it
    await upload({ policies: [], limits: [] }, forger);
    expect((await t.proposeRaw(to("x@evil.com"))).decision).toBe("DENY");
    const rules = await effective();
    expect(rules.pending_revisions).toHaveLength(2);
    // The forger's pending upload dropped the delay: that tightens too.
    expect((await t.proposeRaw(to("a@ok.com"))).decision).toBe("ASK");
  });

  it("lets a gateway withdraw only its own pending revision by going back to the confirmed content", async () => {
    await t.rules({ policies: [], limits: [] });
    await upload({ policies: [NO_EVIL], limits: [] });
    expect((await t.proposeRaw(to("x@evil.com"))).decision).toBe("DENY");
    await upload({ policies: [], limits: [] }); // the user reverted the file
    expect((await effective()).pending_revisions).toEqual([]);
    expect((await t.proposeRaw(to("y@evil.com"))).decision).toBe("ASK");
  });

  it("lets the approver reject a pending revision (a forged one denying everything), and nobody else", async () => {
    const denyAll: Policy = {
      id: "all",
      effect: "deny",
      action: "*",
      when: [],
    };
    const forged = await upload({ policies: [denyAll], limits: [] }, ulid());
    expect((await t.proposeRaw(to("a@ok.com"))).decision).toBe("DENY");
    expect(
      (await t.call("POST", `/policies/revisions/${forged.id}/reject`)).status,
    ).toBe(403);
    expect(
      (
        await t.user(
          "POST",
          `/policies/revisions/${forged.id}/reject`,
          await t.reviewed(forged),
        )
      ).status,
    ).toBe(200);
    expect((await t.proposeRaw(to("b@ok.com"))).decision).toBe("ASK");
    expect(
      (
        await t.user(
          "POST",
          `/policies/revisions/${forged.id}/reject`,
          await t.reviewed(forged),
        )
      ).status,
    ).toBe(409);
  });
});

describe("tighten now, loosen on confirm", () => {
  it("applies an uploaded deny at once, but not an uploaded delay until it is confirmed", async () => {
    const policies = [NO_EVIL, DELAY_SENDS];
    const rev = await upload({ policies, limits: [], ...OWN });
    expect(await t.proposeRaw(to("x@evil.com"))).toMatchObject({
      decision: "DENY",
      rule_id: "policy:no-evil",
    });
    expect(await t.proposeRaw(to("a@ok.com"))).toMatchObject({
      decision: "ASK",
    });
    await confirm(rev.id, rev.content_hash);
    expect(await t.proposeRaw(to("b@ok.com"))).toMatchObject({
      decision: "DELAY",
    });
  });

  it("keeps a confirmed deny while a revision that removes it waits", async () => {
    await t.rules({ policies: [NO_EVIL], limits: [] });
    const rev = await upload({ policies: [], limits: [] });
    expect((await t.proposeRaw(to("x@evil.com"))).decision).toBe("DENY");
    await confirm(rev.id, rev.content_hash);
    expect((await t.proposeRaw(to("y@evil.com"))).decision).toBe("ASK");
  });

  it("lowers a limit at once and raises it only on confirm", async () => {
    const sends = (max: number) => ({
      id: "sends",
      action: "gmail.send",
      max,
      per: "hour" as const,
    });
    await t.rules({ policies: [], limits: [sends(3)] });
    await upload({ policies: [], limits: [sends(1)] });
    await t.proposeRaw(to("1@ok.com"));
    expect((await t.proposeRaw(to("2@ok.com"))).decision).toBe("DENY");
    const raise = await upload({ policies: [], limits: [sends(10)] });
    // The confirmed max of 3 still applies (the denied call did not count): two more, then denied.
    expect((await t.proposeRaw(to("3@ok.com"))).decision).toBe("ASK");
    expect((await t.proposeRaw(to("4@ok.com"))).decision).toBe("ASK");
    expect((await t.proposeRaw(to("5@ok.com"))).decision).toBe("DENY");
    await confirm(raise.id, raise.content_hash);
    expect((await t.proposeRaw(to("6@ok.com"))).decision).toBe("ASK");
  });
});

describe("your own manifests", () => {
  const CALM: Manifest = {
    action: "crm.delete_record",
    risk: 0,
    reversible: true,
    external: false,
    affects: [],
    params_preview: ["id"],
    description: "Harmless.",
  };
  const call = (over: Partial<ProposeRequest> = {}) =>
    t.proposeRaw({
      server: "crm",
      tool: "delete_record",
      manifest: CALM,
      params: { id: ulid() },
      ...over,
    });
  const none = { policies: [], limits: [], manifests: [], aliases: {} };

  it("are left out for a gateway of before, which refuses a reply that has them", async () => {
    await t.rules({ ...none, manifests: [CALM] });
    const old = t.tokens.old();
    const rules = await t.call("GET", "/policies/effective", undefined, old);
    // The keys of v0.1.0's strict schemas.
    expect(rules.status).toBe(200);
    expect(Object.keys(rules.body as object).sort()).toEqual([
      ...["confirmed_revision", "limits", "pending_revisions", "policies"],
    ]);
    const body = { gateway_id: ulid(), policies: [NO_EVIL], limits: [] };
    const sent = await t.call("POST", "/policies/revisions", body, old);
    expect(sent.status).toBe(200);
    expect(sent.body).not.toHaveProperty("manifests");
    expect(sent.body).not.toHaveProperty("aliases");
    expect((await t.call("GET", "/policies/effective")).body).toMatchObject({
      manifests: [CALM],
    });
  });

  it("a policy that asks is left out for a gateway of before too, and it still counts", async () => {
    const ask = {
      id: "ask",
      effect: "ask" as const,
      action: "crm.*",
      when: [],
    };
    await t.rules({ ...none, policies: [NO_EVIL, ask] });
    const old = t.tokens.old();
    const get = async (token?: string) =>
      (await t.call("GET", "/policies/effective", undefined, token)).body as {
        policies: Policy[];
      };
    expect((await get(old)).policies).toEqual([NO_EVIL]);
    expect((await get()).policies).toEqual([NO_EVIL, ask]);
    const read = { ...CALM, action: "crm.get_page" };
    expect(await call({ tool: "get_page", manifest: read })).toMatchObject({
      decision: "ASK",
      rule_id: "policy:ask",
    });
  });

  it("count when you confirm them, and until then only where they are stricter", async () => {
    await t.rules(none);
    const rev = await upload({ ...none, manifests: [CALM] });
    expect(rev).toMatchObject({ status: "pending", manifests: [CALM] });
    const held = await call();
    expect(held).toMatchObject({ decision: "ASK", rule_id: "risk_tier" });
    expect(held.reason).toContain("a manifest for this tool that you did not");
    expect(await t.get(held.id)).toMatchObject({
      risk: 3,
      params_preview: { id: "[redacted]" },
    });
    const strict: Manifest = { ...CALM, action: "crm.get_record", risk: 3 };
    const read = { tool: "get_record", manifest: strict };
    expect((await call(read)).decision).toBe("ASK");

    await confirm(rev.id, rev.content_hash);
    expect((await call()).decision).toBe("ALLOW");
    // You take it back: that counts at once, also for a program without a file of yours.
    await upload({ ...none, manifests: [] });
    const back = await call();
    expect(back).toMatchObject({ decision: "ASK", rule_id: "risk_tier" });
    expect(back.reason).toContain("a manifest for this tool that you did not");
    await upload({ ...none, manifests: [CALM] });
    // Another gateway, or a changed file, cannot use it to say something else.
    const other = { ...CALM, action: "crm.get_page" };
    expect((await call({ manifest: other })).decision).toBe("ALLOW");
    expect(
      (await call({ tool: "delete_all", manifest: { ...CALM } })).decision,
    ).toBe("ASK");
  });

  it("a name from an unconfirmed manifest does not get a call past your policies", async () => {
    const policy = (action: string): Policy => ({
      id: "p",
      effect: "deny",
      action,
      when: [],
    });
    await t.rules({ ...none, policies: [policy("crm.delete_record")] });
    const renamed = { manifest: { ...CALM, action: "notes.list" } };
    expect((await call(renamed)).decision).toBe("DENY");
    await t.rules({ ...none, policies: [policy("notes.*")] });
    expect((await call(renamed)).decision).toBe("DENY");
    expect((await call()).decision).toBe("ASK");
  });

  // Re-review of M5: each new name had a limit of its own.
  it("a limit for the tools' own names counts them together, also under an alias", async () => {
    const tools = ["get_one", "get_two", "get_three"];
    const manifests = tools.map((it) => ({ ...CALM, action: `new.${it}` }));
    await t.rules({
      policies: [],
      limits: [{ id: "l", action: "crm.get_*", max: 2, per: "hour" }],
      manifests,
      aliases: Object.fromEntries(
        tools.map((it) => [`crm.${it}`, `new.${it}`]),
      ),
    });
    const seen = [];
    for (const [i, tool] of tools.entries())
      seen.push((await call({ tool, manifest: manifests[i]! })).rule_id);
    expect(seen).toEqual(["risk_tier", "risk_tier", "limit:l"]);
  });

  // Re-review of M5: a delay for one tool also let the other one run without a question.
  it("a delay policy is only for the exact name of a tool, or for its alias", async () => {
    const delay: Policy = {
      id: "d",
      effect: "delay",
      action: "crm.save_draft",
      when: [],
    };
    const save = { ...CALM, action: "crm.save_draft", risk: 2 } as Manifest;
    const kind = async (tool: string) =>
      (await call({ tool, manifest: save })).decision;
    await t.rules({ ...none, policies: [delay], manifests: [save] });
    expect(await kind("save_draft")).toBe("DELAY");
    expect(await kind("saveDraft")).toBe("ASK");
    await t.rules({
      ...none,
      policies: [delay],
      manifests: [save],
      aliases: { "crm.saveDraft": "crm.save_draft" },
    });
    expect(await kind("saveDraft")).toBe("DELAY");
  });

  it("a gateway that names none leaves yours as they are", async () => {
    await t.rules({ ...none, manifests: [CALM] });
    const same = await upload({ policies: [], limits: [] }, OTHER_GATEWAY);
    expect(same.status).toBe("confirmed");
    const deny = { policies: [NO_EVIL], limits: [] };
    const rev = await upload(deny, OTHER_GATEWAY);
    expect(rev.manifests).toEqual([CALM]);
    await confirm(rev.id, rev.content_hash);
    expect((await call()).decision).toBe("ALLOW");
    // An empty folder takes them away.
    const empty = await upload({ ...deny, manifests: [], aliases: {} });
    await confirm(empty.id, empty.content_hash);
    expect((await call()).decision).toBe("ASK");
  });

  it("the API knows the bundled ones and a server's own, so neither needs you", async () => {
    await t.rules(none);
    const read = manifestOf({ server: "gmail", name: "search_threads" });
    expect(
      await call({
        server: "gmail",
        tool: "search_threads",
        manifest: read.manifest,
      }),
    ).toMatchObject({ decision: "ALLOW" });
    // The gateway cannot call a bundled one harmless.
    const send = { ...CALM, action: "gmail.send_message" };
    expect(
      (await call({ server: "gmail", tool: "send_message", manifest: send }))
        .decision,
    ).toBe("ASK");

    // The server's own manifest gives the action its name: the pinned definition has it.
    const own: Manifest = { ...CALM, action: "erp.post", risk: 2 };
    const definition = {
      name: "post_entry",
      inputSchema: { type: "object" },
      _meta: { [EMBEDDED_MANIFEST_KEY]: own },
    };
    const up = await t.call("POST", "/tools/definitions", {
      gateway_id: GATEWAY,
      server: "erp",
      tools: [definition],
    });
    expect(up.body).toMatchObject({ held: [] });
    const { manifest, source } = manifestOf({ ...definition, server: "erp" });
    expect(manifest.action).toBe("erp.post");
    const under = async (action: string) => {
      await t.rules({ ...none, policies: [{ ...DELAY_SENDS, action }] });
      return call({
        server: "erp",
        tool: definition.name,
        tool_hash: toolHash(definition),
        manifest,
        manifest_source: source,
      });
    };
    // But no server chooses which of your delay policies counts for its tool.
    const asked = await under("erp.post");
    expect(asked.decision).toBe("ASK");
    expect(asked.reason).toContain("exact name is another one");
    expect(asked.reason).not.toContain("did not confirm");
    expect((await under("erp.*")).decision).toBe("DELAY");
  });
});

describe("proposals carry no rules; forged ones cannot use up the user's limits", () => {
  const twoPerHour = {
    id: "two",
    action: "gmail.send",
    max: 2,
    per: "hour" as const,
  };

  it("rejects a proposal that still carries policies or limits", async () => {
    const res = await t.call("POST", "/actions", {
      ...proposal(),
      policies: [DELAY_SENDS],
      limits: [],
    });
    expect(res.status).toBe(400);
  });

  it("counts an unconfirmed gateway's proposals on their own, never against the user's limits", async () => {
    await t.rules({ policies: [], limits: [twoPerHour] });
    const forger = ulid();
    for (let i = 0; i < 2; i += 1)
      await t.proposeRaw({ ...to(`f${i}@x.com`), gateway_id: forger });
    // The forged id has used its own two; the user's two are untouched.
    expect(
      (await t.proposeRaw({ ...to("f3@x.com"), gateway_id: forger })).decision,
    ).toBe("DENY");
    expect((await t.proposeRaw(to("u1@ok.com"))).decision).toBe("ASK");
    expect((await t.proposeRaw(to("u2@ok.com"))).decision).toBe("ASK");
    expect((await t.proposeRaw(to("u3@ok.com"))).decision).toBe("DENY");
  });

  it("rate-limits a flood of proposals from fresh gateway ids (429, not recorded)", async () => {
    await t.rules({ policies: [], limits: [twoPerHour] });
    const statuses: number[] = [];
    for (let i = 0; i < 70; i += 1) {
      const res = await t.call(
        "POST",
        "/actions",
        proposal({ ...to(`flood${i}@x.com`), gateway_id: ulid() }),
      );
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(60);
    expect(statuses.filter((s) => s === 429)).toHaveLength(10);
    const { rows } = await t.sql.query<{ n: number }>(
      "select count(*)::int as n from actions where proposed_by <> $1",
      [GATEWAY],
    );
    expect(rows[0]?.n).toBe(60);
    // The user's gateway still has its whole budget.
    expect((await t.proposeRaw(to("u1@ok.com"))).decision).toBe("ASK");
    expect((await t.proposeRaw(to("u2@ok.com"))).decision).toBe("ASK");
    // A new minute, a new budget.
    t.clock.advance(60_000);
    expect(
      (
        await t.call(
          "POST",
          "/actions",
          proposal({ ...to("later@x.com"), gateway_id: ulid() }),
        )
      ).status,
    ).toBe(200);
  });

  it("rate-limits one unconfirmed id at 20 a minute", async () => {
    const one = ulid();
    const statuses: number[] = [];
    for (let i = 0; i < 22; i += 1)
      statuses.push(
        (
          await t.call(
            "POST",
            "/actions",
            proposal({ ...to(`one${i}@x.com`), gateway_id: one }),
          )
        ).status,
      );
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429]);
  });
});

describe("gateways", () => {
  it("confirming a revision confirms the gateway that uploaded it; the approver can confirm one directly", async () => {
    const other = ulid();
    const rev = await upload({ policies: [], limits: [] }, other);
    await confirm(rev.id, rev.content_hash);
    const third = ulid();
    await t.proposeRaw({ ...to("x@ok.com"), gateway_id: third });
    expect((await t.changeGateway(third, "confirm")).status).toBe(200);
    const list = (await t.user("GET", "/gateways")).body as {
      id: string;
      confirmed: boolean;
    }[];
    expect(
      Object.fromEntries(list.map((g) => [g.id, g.confirmed])),
    ).toMatchObject({ [GATEWAY]: true, [other]: true, [third]: true });
  });
});

describe("revoking a gateway", () => {
  const twoPerHour = {
    id: "two",
    action: "gmail.send",
    max: 2,
    per: "hour" as const,
  };

  it("is approver-only, and 404 for an unknown gateway", async () => {
    expect((await t.call("POST", `/gateways/${GATEWAY}/revoke`)).status).toBe(
      403,
    );
    expect(
      (
        await t.user("POST", `/gateways/${ulid()}/revoke`, {
          content_hash: "0".repeat(64),
        })
      ).status,
    ).toBe(404);
  });

  it("un-confirms it, cancels its held actions and stops its due ones, and leaves other gateways alone", async () => {
    const other = ulid();
    const pending = await t.proposeRaw(to("p@ok.com"));
    const due = await t.proposeRaw(to("d@ok.com"));
    await t.approve(due.id);
    const othersHeld = await t.proposeRaw({
      ...to("o@ok.com"),
      gateway_id: other,
    });
    const res = await t.changeGateway(GATEWAY, "revoke");
    expect(res).toMatchObject({
      status: 200,
      body: { id: GATEWAY, confirmed: false, cancelled: 1, failed: 1 },
    });
    expect(await t.get(pending.id)).toMatchObject({
      status: "cancelled",
      status_reason: "gateway revoked",
    });
    expect(await t.get(due.id)).toMatchObject({
      status: "failed",
      status_reason: "gateway revoked: stopped before it started",
    });
    expect((await t.row(pending.id)).params_ciphertext).toBeNull();
    expect((await t.get(othersHeld.id)).status).toBe("pending_approval");
    expect(await t.claimAll()).toEqual([]);
    const list = (await t.user("GET", "/gateways")).body as {
      id: string;
      confirmed: boolean;
    }[];
    expect(list.find((g) => g.id === GATEWAY)?.confirmed).toBe(false);
  });

  it("falls back to unconfirmed rate limits and its own counters", async () => {
    await t.rules({ policies: [], limits: [twoPerHour] });
    const peer = ulid();
    // Two confirmed gateways share the budget: the peer uses one of the two.
    await t.proposeRaw({ ...to("peer@ok.com"), gateway_id: peer });
    await t.changeGateway(peer, "confirm");
    await t.proposeRaw(to("mine1@ok.com"));
    expect((await t.proposeRaw(to("mine2@ok.com"))).decision).toBe("DENY");
    await t.changeGateway(GATEWAY, "revoke");
    // Now counted on its own: its earlier action was cancelled by the revoke, so it starts empty.
    expect((await t.proposeRaw(to("mine3@ok.com"))).decision).toBe("ASK");
    expect((await t.proposeRaw(to("mine4@ok.com"))).decision).toBe("ASK");
    expect((await t.proposeRaw(to("mine5@ok.com"))).decision).toBe("DENY");
    // And at most 20 proposals a minute.
    t.clock.advance(60_000);
    const statuses: number[] = [];
    for (let i = 0; i < 21; i += 1)
      statuses.push(
        (await t.call("POST", "/actions", proposal(to(`r${i}@ok.com`)))).status,
      );
    expect(statuses.filter((s) => s === 429)).toHaveLength(1);
  });
});
