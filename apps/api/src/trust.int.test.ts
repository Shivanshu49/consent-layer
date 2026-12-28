import {
  type EffectivePolicies,
  type ProposeRequest,
  TRUST_APPROVALS,
  type TrustView,
  gatewayHash,
  trustHash,
  trustKey,
  trustSubject,
} from "@consent-layer/core";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pairPhone, signedInBrowser } from "../test/enrol.js";
import {
  DELAY_SENDS,
  GATEWAY,
  OTHER_GATEWAY,
  OWN,
  SEND,
  type TestApi,
  proposal,
  startTestApi,
} from "../test/harness.js";

let t: TestApi;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t.close());
const DAY = 86_400_000;
let tool_hash: string;
beforeEach(async () => {
  await t.reset();
  await t.rules({ policies: [], limits: [] });
  await t.define("Sends.", "mail2");
  ({ tool_hash } = await t.define());
});

/** The same kind each time: another subject and body, the same person. */
const send = (over: Partial<ProposeRequest> = {}) =>
  t.proposeRaw({
    tool_hash,
    ...over,
    params: {
      to: "bob@example.com",
      subject: ulid(),
      body: "Hi",
      ...over.params,
    },
  });
const list = async () => (await t.user("GET", "/trust")).body as TrustView[];
/** Asks and approves, and gives what the last approval offers. */
async function approve(times: number, over: Partial<ProposeRequest> = {}) {
  let offer: string | undefined;
  for (let i = 0; i < times; i += 1) {
    const asked = await send(over);
    expect(asked).toMatchObject({
      decision: "ASK",
      status: "pending_approval",
    });
    const reply = await t.approve(asked.id);
    expect(reply.status).toBe(200);
    offer = (reply.body as { trust_offer?: string }).trust_offer;
  }
  return offer;
}
const confirm = (it: TrustView, content_hash = it.content_hash) =>
  t.user("POST", `/trust/${it.id}/confirm`, { content_hash });
const reset = (id: string) => t.user("POST", `/trust/${id}/reset`);
/** Five approvals, and your confirmation. */
async function trusted(over: Partial<ProposeRequest> = {}): Promise<TrustView> {
  const offer = await approve(TRUST_APPROVALS, over);
  const it = (await list()).find((row) => row.id === offer)!;
  const reply = await confirm(it);
  expect(reply.status).toBe(200);
  return reply.body as TrustView;
}
const events = async (type: string) =>
  (
    await t.sql.query<{ payload: object; actor: string; details: object }>(
      "select e.payload, e.actor, d.content as details from audit_events e left join audit_details d on d.seq = e.seq where e.event_type = $1 order by e.seq",
      [type],
    )
  ).rows;

describe("learned trust", () => {
  it("offers a kind of call after five approvals, and changes nothing by itself", async () => {
    expect(await approve(TRUST_APPROVALS - 1)).toBeUndefined();
    expect(await list()).toEqual([]);
    const offer = await approve(1);
    expect(await list()).toEqual([
      expect.objectContaining({
        id: offer,
        agent: "test-agent",
        server: "mail",
        tool: "send_email",
        targets: ["bob@example.com"],
        parameters: ["body", "subject", "to"],
        approvals: TRUST_APPROVALS,
        confirmed_at: null,
      }),
    ]);
    expect(await send()).toMatchObject({
      decision: "ASK",
      rule_id: "risk_tier",
    });
  });

  it("delays such a call once you confirmed it, and says why", async () => {
    const it = await trusted();
    expect(it.confirmed_at).toBeTruthy();
    const staged = await send();
    expect(staged).toMatchObject({
      decision: "DELAY",
      rule_id: "trust",
      status: "staged",
    });
    expect(staged.reason).toMatch(
      /^Runs after an undo window: you approved such calls 5 times, and confirmed on \d{4}-\d\d-\d\d that they need no question\.$/,
    );
    expect(staged.execute_at).toBeTruthy();
    const { kill_switch } = await t.claim();
    expect(kill_switch).toBe(false);
    expect((await t.get(staged.id)).status).toBe("staged");
    const event = (await events("trust.confirmed")).at(-1);
    expect(event).toMatchObject({
      actor: "user",
      payload: {
        trust_id: it.id,
        tool: "send_email",
        approvals: 5,
        via: "token",
      },
      details: { targets: ["bob@example.com"] },
    });
    // The chain itself has no address: nobody could erase it there.
    expect(JSON.stringify(event!.payload)).not.toContain("bob@");
  });

  it.each<[string, Partial<ProposeRequest>]>([
    ["another person", { params: { to: "eve@example.com" } }],
    ["one more person", { params: { to: "bob@example.com, eve@example.com" } }],
    ["a hidden copy", { params: { bcc: "eve@example.com" } }],
    ["one more parameter", { params: { attachments: ["/home/test/a.pdf"] } }],
    ["another agent", { agent: "other-agent" }],
    ["another server", { server: "mail2" }],
    ["content that the agent read", { provenance: "untrusted_content" }],
    ["an unknown origin of a hold", { hold_for_review: "couldn't read it" }],
    ["another risk", { manifest: { ...SEND, risk: 3 } }],
  ])("still asks for %s", async (_, over) => {
    await trusted();
    expect((await send()).decision).toBe("DELAY");
    expect((await send(over)).decision).not.toMatch(/DELAY|ALLOW/);
  });

  it("asks again if the tool's definition changed, also after you reviewed it", async () => {
    await trusted();
    expect((await send()).decision).toBe("DELAY");
    const { review, tool_hash: changed } = await t.define("Sends it.");
    expect((await send({ tool_hash: changed })).decision).toBe("ASK");
    const { content_hash } = (await t.user("GET", `/tools/reviews/${review}`))
      .body as { content_hash: string };
    const done = await t.user("POST", `/tools/reviews/${review}/confirm`, {
      content_hash,
    });
    expect(done.status).toBe(200);
    expect(await send({ tool_hash: changed })).toMatchObject({
      decision: "ASK",
      rule_id: "risk_tier",
    });
  });

  it("never counts without a definition, as from the Claude Code hook or an SDK", async () => {
    await approve(TRUST_APPROVALS, { tool_hash: undefined });
    expect(await list()).toEqual([]);
    await trusted();
    expect((await send({ tool_hash: undefined })).decision).toBe("ASK");
  });

  it("asks for a line break in a subject, which can add a recipient", async () => {
    await trusted();
    const subject = "Report\r\nBcc: eve@evil.example";
    expect((await send({ params: { subject } })).decision).toBe("ASK");
  });

  it("never counts for a gateway that you did not confirm", async () => {
    await approve(TRUST_APPROVALS, { gateway_id: OTHER_GATEWAY });
    expect(await list()).toEqual([]);
    await trusted();
    const other = await send({ gateway_id: OTHER_GATEWAY });
    expect(other.decision).toBe("ASK");
  });

  it("keeps your rules and limits: a deny, a limit and the kill switch win", async () => {
    await trusted();
    await t.rules({
      policies: [],
      limits: [{ id: "one", action: "gmail.send", max: 6, per: "day" }],
    });
    expect((await send()).decision).toBe("DELAY");
    expect((await send()).decision).toBe("DENY");
    await t.rules({
      policies: [{ id: "no", effect: "deny", action: "gmail.send", when: [] }],
      limits: [],
    });
    expect((await send()).decision).toBe("DENY");
    await t.rules({ policies: [], limits: [] });
    await t.killSwitch(true);
    expect((await send()).decision).toBe("DENY");
    await t.killSwitch(false);
  });

  it("counts only approvals that asked because of the risk", async () => {
    await approve(TRUST_APPROVALS, { provenance: "untrusted_content" });
    await approve(TRUST_APPROVALS, { manifest: { ...SEND, risk: 3 } });
    // The preview of this manifest does not show who gets it.
    await t.rules({
      policies: [],
      limits: [],
      ...OWN,
      manifests: [{ ...SEND, params_preview: ["subject"] }],
    });
    await approve(TRUST_APPROVALS, {
      manifest: { ...SEND, params_preview: ["subject"] },
    });
    expect((await t.sql.query("select 1 from trust")).rowCount).toBe(0);
  });

  it("does not count for an older gateway: it would refuse to run the call", async () => {
    await trusted();
    const { body } = await t.call(
      "POST",
      "/actions",
      proposal({
        tool_hash,
        params: { to: "bob@example.com", subject: "x", body: "y" },
      }),
      t.tokens.old(),
    );
    expect(body).toMatchObject({ decision: "ASK", rule_id: "risk_tier" });
    expect((await send()).decision).toBe("DELAY");
  });

  it("counts the approvals of thirty days only", async () => {
    await approve(TRUST_APPROVALS - 1);
    t.clock.advance(31 * DAY);
    expect(await approve(1)).toBeUndefined();
    expect(await list()).toEqual([]);
    expect(await approve(TRUST_APPROVALS - 1)).toBeDefined();
    const [it] = await list();
    // The offer ends too.
    t.clock.advance(31 * DAY);
    expect(await list()).toEqual([]);
    expect((await confirm(it!)).status).toBe(404);
    await t.sweep();
    expect((await t.sql.query("select 1 from trust")).rowCount).toBe(0);
  });

  it("needs a confirmation of exactly what you saw, once", async () => {
    const offer = await approve(TRUST_APPROVALS);
    const [it] = await list();
    expect(it?.id).toBe(offer);
    expect((await confirm(it!, "0".repeat(64))).status).toBe(409);
    expect((await send()).decision).toBe("ASK");
    expect((await t.user("POST", `/trust/${it!.id}/confirm`)).status).toBe(400);
    expect((await confirm(it!)).status).toBe(200);
    expect((await confirm(it!)).status).toBe(409);
    expect((await events("trust.confirmed")).length).toBeGreaterThan(0);
    // No new offers for what you confirmed.
    expect((await list()).length).toBe(1);
  });

  it("a gateway token can neither read, confirm nor reset it", async () => {
    await approve(TRUST_APPROVALS);
    const [it] = await list();
    for (const [method, path, body] of [
      ["GET", "/trust", undefined],
      ["GET", `/trust/${it!.id}`, undefined],
      ["POST", `/trust/${it!.id}/confirm`, { content_hash: it!.content_hash }],
      ["POST", `/trust/${it!.id}/reset`, {}],
    ] as const)
      expect((await t.call(method, path, body)).status, path).toBe(403);
  });
});

describe("trust ends", () => {
  it("when you reset it: nothing that waits only because of it ever runs", async () => {
    const it = await trusted();
    await t.claimAll();
    const staged = await send();
    const due = await send();
    // Its undo window ended, and no gateway has it yet.
    t.clock.advance(125_000);
    expect(await t.service.fire(due.id)).toBe("fired");
    const asked = await send({ params: { to: "eve@example.com" } });
    expect((await reset(it.id)).body).toEqual({
      id: it.id,
      cancelled: 1,
      failed: 1,
    });
    expect((await t.get(staged.id)).status).toBe("cancelled");
    expect((await t.get(due.id)).status).toBe("failed");
    expect((await t.get(asked.id)).status).toBe("pending_approval");
    expect((await t.claim()).actions).toEqual([]);
    expect((await send()).decision).toBe("ASK");
    expect(await list()).toEqual([]);
    expect((await reset(it.id)).status).toBe(404);
    expect((await events("trust.reset")).at(-1)).toMatchObject({
      actor: "user",
      payload: { reason: "reset", cancelled: 1, failed: 1, via: "token" },
    });
  });

  it("when you cancel one of these calls: the others are cancelled with it", async () => {
    await trusted();
    const [one, two] = [await send(), await send()];
    expect((await t.user("POST", `/actions/${one.id}/cancel`)).status).toBe(
      200,
    );
    expect((await t.get(two.id)).status).toBe("cancelled");
    expect((await send()).decision).toBe("ASK");
    expect((await events("trust.reset")).at(-1)).toMatchObject({
      payload: { reason: "cancelled", cancelled: 1 },
    });
  });

  it("when you deny one that asked, also before you confirmed it", async () => {
    await approve(TRUST_APPROVALS - 1);
    const asked = await send();
    expect((await t.user("POST", `/actions/${asked.id}/deny`)).status).toBe(
      200,
    );
    expect(await approve(1)).toBeUndefined();
    expect(await list()).toEqual([]);
    await approve(TRUST_APPROVALS - 1);
    const [it] = await list();
    expect((await confirm(it!)).status).toBe(200);
    // Untrusted content asks although you trust the kind; your deny says something about both.
    expect((await send()).decision).toBe("DELAY");
    const tainted = await send({ provenance: "untrusted_content" });
    expect(tainted.status).toBe("pending_approval");
    await t.user("POST", `/actions/${tainted.id}/deny`);
    expect((await send()).decision).toBe("ASK");
  });

  it("not when one expires, and a call that a policy delays stays", async () => {
    const it = await trusted();
    await t.rules({ policies: [DELAY_SENDS], limits: [] });
    const ruled = await send();
    expect(ruled.rule_id).toBe(`policy:${DELAY_SENDS.id}`);
    await reset(it.id);
    expect((await t.get(ruled.id)).status).toBe("staged");
  });

  /** Holds a lock while `work` starts more. Its argument waits until so many of them wait. */
  async function holding(
    lock: string,
    work: (waiting: (n: number) => Promise<void>) => Promise<() => unknown>,
  ) {
    const other = await t.sql.connect();
    try {
      await other.query("begin");
      await other.query(lock);
      const rest = await work((n) =>
        expect
          .poll(async () => {
            const { rows } = await t.sql.query<{ n: number }>(
              "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
            );
            return rows[0]!.n;
          })
          .toBe(n),
      );
      await other.query("commit");
      await rest();
    } finally {
      other.release();
    }
  }

  it("when you revoke the gateway while its call waits", async () => {
    await trusted();
    const all = (await t.user("GET", "/gateways")).body as Parameters<
      typeof gatewayHash
    >[0][];
    const content_hash = gatewayHash(all.find(({ id }) => id === GATEWAY)!);
    await holding("select 1 from settings for update", async (waiting) => {
      const path = `/gateways/${GATEWAY}/revoke`;
      const revoke = t.user("POST", path, { content_hash });
      await waiting(1);
      const call = send();
      await waiting(2);
      return async () => {
        expect((await revoke).status).toBe(200);
        expect((await call).decision).toBe("ASK");
      };
    });
  });

  it("when you restore a backup, as docs/up.md says", async () => {
    const it = await trusted();
    const text = readFileSync(
      join(import.meta.dirname, "../../../docs/up.md"),
      "utf8",
    );
    const [, sql] = /<<'SQL'\n(INSERT INTO settings[^]*?)\nSQL\n/.exec(text)!;
    await t.sql.query(sql!);
    expect(await list()).toEqual([]);
    expect((await confirm(it)).status).toBe(404);
    await t.killSwitch(false);
    expect((await send()).decision).toBe("ASK");
  });

  /** What else can change `two`, while you cancel another call of its kind. */
  it.each<[string, (two: string) => Promise<unknown>, string, unknown]>([
    ["its timer fires", (id) => t.service.fire(id), "cancelled", "skipped"],
    [
      "its gateway withdraws it",
      (id) => t.service.withdraw(id).catch((e: Error) => e.message),
      "cancelled",
      "Cannot withdraw: the action is cancelled",
    ],
    [
      "its lease ends",
      (id) => t.service["failLapsed"](id),
      "failed",
      undefined,
    ],
  ])(
    "without a deadlock when %s at the same moment",
    async (_, change, status, result) => {
      await trusted();
      const two = await send();
      t.clock.advance(125_000);
      if (status === "failed") {
        expect(await t.service.fire(two.id)).toBe("fired");
        t.clock.advance(DAY);
      }
      const one = await send();
      // The audit log's lock. The cancel is the first to wait for it, and then needs the other action.
      await holding(
        "select pg_advisory_xact_lock(x'434c0003'::bigint)",
        async (waiting) => {
          const cancel = t.user("POST", `/actions/${one.id}/cancel`);
          await waiting(1);
          const changed = change(two.id);
          await waiting(2);
          return async () => {
            expect((await cancel).status).toBe(200);
            expect(await changed).toEqual(result);
            expect((await t.get(two.id)).status).toBe(status);
          };
        },
      );
    },
  );

  it("stays right when approvals, denials and confirmations race", async () => {
    await approve(TRUST_APPROVALS);
    const [it] = await list();
    const asked = await Promise.all(Array.from({ length: 8 }, () => send()));
    const replies = await Promise.all([
      confirm(it!),
      ...asked.map(({ id }, i) =>
        i % 2 ? t.approve(id) : t.user("POST", `/actions/${id}/deny`),
      ),
      send(),
      reset(it!.id),
    ]);
    // No deadlock (that would be a 503), whatever came first.
    for (const reply of replies)
      if ("body" in reply) expect([200, 404, 409]).toContain(reply.status);
    const left = await list();
    const next = await send();
    expect(next.decision).toBe(left[0]?.confirmed_at ? "DELAY" : "ASK");
  });

  it("your erase forgets what you did not confirm, and an old action's kind", async () => {
    await approve(TRUST_APPROVALS);
    await trusted({ params: { to: "ann@example.com" } });
    for (const id of await t.claimAll())
      await t.call("POST", `/actions/${id}/result`, {
        gateway_id: GATEWAY,
        status: "done",
      });
    t.clock.advance(1);
    const reply = await t.user("POST", "/data/erase", { before: "now" });
    expect(reply.status).toBe(200);
    expect((await list()).map((row) => row.targets)).toEqual([
      ["ann@example.com"],
    ]);
    const { rowCount } = await t.sql.query(
      "select 1 from actions where status = 'done' and trust_key is not null",
    );
    expect(rowCount).toBe(0);
  });
});

describe("who can see and change trust", () => {
  it("the gateway gets the keys of what you confirmed, and an older one does not", async () => {
    const rules = async () =>
      (await t.call("GET", "/policies/effective")).body as EffectivePolicies;
    await approve(TRUST_APPROVALS);
    expect((await rules()).trusted).toEqual([]);
    const [it] = await list();
    await confirm(it!);
    const subject = trustSubject({
      ...{ agent: "test-agent", server: "mail", tool: "send_email", tool_hash },
      params: { to: "bob@example.com", subject: "x", body: "y" },
    })!;
    expect((await rules()).trusted).toEqual([
      trustKey(t.env.serviceSecret, subject),
    ]);
    expect(it!.content_hash).toBe(trustHash(subject));
  });

  it("the paired phone confirms with its proof; then the terminal cannot, and the desktop only resets", async () => {
    await approve(TRUST_APPROVALS);
    const [it] = await list();
    const { browser } = await signedInBrowser(t);
    const phone = await pairPhone(t);
    expect((await confirm(it!)).status).toBe(403);
    const path = `/trust/${it!.id}/confirm`;
    const body = { content_hash: it!.content_hash };
    expect((await browser.fetch("POST", path, body)).status).toBe(403);
    expect((await phone.request("POST", path, body)).status).toBe(403);
    const step_up = await phone.stepUp(
      "confirm_trust",
      it!.id,
      it!.content_hash,
    );
    const done = await phone.browser.fetch("POST", path, { ...body, step_up });
    expect(done.status).toBe(200);
    expect((await send()).decision).toBe("DELAY");
    const undone = await browser.fetch("POST", `/trust/${it!.id}/reset`, {});
    expect(undone.status).toBe(200);
    expect((await send()).decision).toBe("ASK");
    expect((await events("trust.reset")).at(-1)).toMatchObject({
      payload: { reason: "reset", via: "session" },
    });
  });
});
