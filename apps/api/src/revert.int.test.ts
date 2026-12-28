import {
  type Manifest,
  type ProposeResponse,
  undoHash,
} from "@consent-layer/core";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DELAY_SENDS,
  GATEWAY,
  OTHER_GATEWAY,
  type Reply,
  type TestApi,
  proposal,
  startTestApi,
} from "../test/harness.js";
import { pairPhone } from "../test/enrol.js";

let t: TestApi;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t.close());
beforeEach(() => t.reset());

const trash = (over: Partial<Manifest> = {}): Manifest => ({
  manifest_version: "0.2",
  action: "mail.trash",
  risk: 2,
  reversible: true,
  external: false,
  affects: ["data"],
  description: "Move a message to the trash.",
  undo: { tool: "untrash", params: { id: { param: "id" } } },
  ...over,
});
const TRASH = trash();
const UNTRASH = trash({
  action: "mail.untrash",
  undo: { tool: "trash", params: { id: { param: "id" } } },
});
const REVERSE = { tool: "untrash", params: { id: "m1" } };
const day = 86_400_000;

/** `by` is the manifest that the gateway made the reverse call from. */
const report = (
  id: string,
  undo?: object,
  gateway_id = GATEWAY,
  by: Manifest = TRASH,
) =>
  t.call("POST", `/actions/${id}/result`, {
    gateway_id,
    status: "done",
    ...(undo ? { undo: { ...undo, rule: undoHash(by.undo!) } } : {}),
  });
/** An action that asked, was approved, ran, and can be reversed. */
async function finished(
  rules: Parameters<TestApi["propose"]>[0] = {},
): Promise<string> {
  const { id, decision } = await t.propose({
    manifests: [TRASH, UNTRASH],
    ...rules,
    tool: "trash",
    manifest: TRASH,
    params: { id: "m1" },
  });
  expect(decision).toBe("ASK");
  expect((await t.approve(id)).status).toBe(200);
  expect((await t.claim()).actions.map((a) => a.id)).toEqual([id]);
  expect((await report(id, REVERSE)).status).toBe(200);
  return id;
}
const press = (id: string) => t.user("POST", `/actions/${id}/revert`);
const undoing = (over: Parameters<TestApi["proposeRaw"]>[0] = {}) => ({
  tool: "untrash",
  manifest: UNTRASH,
  params: { id: "m1" },
  provenance: "unknown" as const,
  ...over,
});
const events = async (id: string) =>
  (
    await t.sql.query<{ event_type: string; payload: object }>(
      "select event_type, payload from audit_events where action_id = $1 order by seq",
      [id],
    )
  ).rows;

describe("a revert", () => {
  it("is asked for, proposed by the gateway, and waits for its own approval", async () => {
    const id = await finished();
    expect((await t.get(id)).revert).toEqual({
      state: "ready",
      id: null,
      status: null,
    });
    const asked = await press(id);
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({
      status: "done",
      revert: { state: "asked" },
    });
    // Nothing waits or runs yet.
    expect((await t.user("GET", "/actions")).body).toHaveLength(1);

    const { reverts, actions } = await t.claim();
    expect(actions).toEqual([]);
    expect(reverts).toEqual([
      { id, agent: "test-agent", server: "mail", ...REVERSE },
    ]);
    expect((await t.claim()).reverts, "each goes out once").toBeUndefined();

    const res = await t.proposeRaw(undoing({ reverts: id }));
    expect(res).toMatchObject({ decision: "ASK", status: "pending_approval" });
    expect(res.reason).toContain(
      `You asked to reverse mail.trash (action ${id})`,
    );
    // The approver key asked: that is you.
    expect(await t.get(res.id)).toMatchObject({
      reverts: id,
      provenance: "user",
      provenance_detail: null,
    });
    expect((await t.get(id)).revert).toEqual({
      state: "proposed",
      id: res.id,
      status: "pending_approval",
    });
    expect((await press(id)).status, "one at a time").toBe(409);

    await t.approve(res.id);
    expect((await t.claim()).actions).toMatchObject([
      { id: res.id, tool: "untrash", params: { id: "m1" } },
    ]);
    const back = { tool: "trash", params: { id: "m1" } };
    await report(res.id, back, GATEWAY, UNTRASH);
    expect((await t.get(id)).revert).toMatchObject({ status: "done" });
    expect((await press(id)).status, "it is reversed").toBe(409);
    expect((await press(res.id)).status, "and that one can be, too").toBe(200);

    expect((await events(id)).map((e) => e.event_type)).toContain(
      "action.revert_asked",
    );
    expect((await events(res.id))[0]).toMatchObject({
      event_type: "action.proposed",
      payload: { reverts: id },
    });
  });

  it("asks also where a policy would let it run by itself", async () => {
    const delay = { ...DELAY_SENDS, action: "mail.untrash" };
    const read = { ...UNTRASH, risk: 0 as const };
    const cases: [Parameters<typeof finished>[0], Manifest][] = [
      [{ policies: [delay] }, UNTRASH],
      [{ manifests: [TRASH, read] }, read],
    ];
    for (const [rules, manifest] of cases) {
      await t.reset();
      const id = await finished(rules);
      // The rules alone let it run.
      const alone = await t.proposeRaw(
        undoing({ manifest, params: { id: "other" } }),
      );
      expect(["DELAY", "ALLOW"]).toContain(alone.decision);
      await press(id);
      await t.claim();
      const res = await t.proposeRaw(undoing({ manifest, reverts: id }));
      expect(res).toMatchObject({ decision: "ASK", rule_id: "revert" });
    }
  });

  it("is denied by a deny policy, and you can ask again", async () => {
    const id = await finished({
      policies: [
        { id: "no", effect: "deny", action: "mail.untrash", when: [] },
      ],
    });
    await press(id);
    await t.claim();
    const res = await t.proposeRaw(undoing({ reverts: id }));
    expect(res.decision).toBe("DENY");
    expect((await t.get(id)).revert).toEqual({
      state: "ready",
      id: res.id,
      status: "denied",
    });
    expect((await press(id)).status).toBe(200);
  });

  it("is only the call that you asked for, from the gateway that ran the action", async () => {
    const id = await finished();
    const refused = async (over: Parameters<typeof undoing>[0]) => {
      const { status } = await t.call("POST", "/actions", {
        id: ulid(),
        gateway_id: GATEWAY,
        agent: "a",
        server: "mail",
        manifest_source: "local",
        kill_switch: false,
        protected_paths: { base_dir: "/w", home_dir: "/h", paths: [] },
        ...undoing({ reverts: id, ...over }),
      });
      expect(status).toBe(409);
    };
    await refused({}); // you did not ask yet
    await press(id);
    await refused({ params: { id: "m2" } });
    await refused({ tool: "trash", manifest: TRASH });
    await refused({ server: "other" });
    await refused({ gateway_id: OTHER_GATEWAY });
    await refused({ reverts: ulid() });
    expect((await t.claim(OTHER_GATEWAY)).reverts).toBeUndefined();
    t.clock.advance(121_000);
    await refused({}); // too late
    expect((await t.claim()).reverts).toBeUndefined();
    // The page says that no gateway answered, and offers it again.
    expect((await t.get(id)).revert).toMatchObject({ state: "unanswered" });
    expect((await press(id)).status).toBe(200);
  });

  it("says who pressed it, and which values the tool server gave", async () => {
    const draft = trash({
      action: "mail.draft",
      undo: {
        tool: "drop_draft",
        params: { id: { result: "id" }, all: { value: false } },
      },
    });
    const drop = trash({ action: "mail.drop_draft", risk: 3 });
    delete drop.undo;
    await t.rules({ policies: [], limits: [], manifests: [draft, drop] });
    const answer = { tool: "drop_draft", params: { id: "d9", all: false } };
    const make = async () => {
      const call = { tool: "draft", manifest: draft, params: { n: ulid() } };
      const { id } = await t.proposeRaw(call);
      await t.approve(id);
      await t.claim();
      expect((await report(id, answer, GATEWAY, draft)).status).toBe(200);
      return `/actions/${id}/revert`;
    };
    const paths = [await make(), await make()] as const;
    const phone = await pairPhone(t);
    const asked = async (pressed: Reply) => {
      expect(pressed.status).toBe(200);
      const { id } = pressed.body as { id: string };
      expect((await t.claim()).reverts).toHaveLength(1);
      const res = await t.proposeRaw({
        ...answer,
        manifest: drop,
        // Also if the gateway says that it was you.
        provenance: "user",
        reverts: id,
      });
      expect(res.decision).toBe("ASK");
      const got = await t.get(res.id);
      await t.user("POST", `/actions/${res.id}/deny`);
      return got;
    };
    const given =
      "The tool server's answer gave id: make sure that it names the right thing.";
    const byBrowser = await asked(await phone.browser.fetch("POST", paths[0]));
    expect(byBrowser).toMatchObject({
      provenance: "unknown",
      provenance_detail: `Revert was pressed in a signed-in browser. An agent that controls this browser can press it too. ${given}`,
    });
    expect(byBrowser.reason).toMatch(/^Revert was pressed for mail\.draft /);
    const byPhone = await asked(await phone.request("POST", paths[1]));
    expect(byPhone).toMatchObject({
      provenance: "user",
      provenance_detail: given,
    });
    expect(byPhone.reason).toMatch(/^You asked to reverse mail\.draft /);
  });

  it("is over once you correct the manifest that named it", async () => {
    const id = await finished();
    await press(id);
    const other = trash({
      undo: { tool: "untrash", params: { id: { param: "message" } } },
    });
    await t.rules({ policies: [], limits: [], manifests: [other, UNTRASH] });
    const res = await t.call("POST", "/actions", proposal(undoing({ reverts: id }))); // prettier-ignore
    expect(res.status).toBe(409);
    t.clock.advance(121_000);
    const again = await press(id);
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain("names another reverse call");
  });

  it("is not offered if the gateway made the call from the rule of before", async () => {
    const { id } = await t.propose({
      manifests: [TRASH, UNTRASH],
      ...{ tool: "trash", manifest: TRASH, params: { id: "m1" } },
    });
    await t.approve(id);
    await t.claim();
    // You correct the values while the action runs. The tool is the same.
    const other = trash({
      undo: { tool: "untrash", params: { id: { result: "id" } } },
    });
    await t.rules({ policies: [], limits: [], manifests: [other, UNTRASH] });
    expect((await report(id, REVERSE)).status).toBe(200);
    expect(await t.get(id)).toMatchObject({ status: "done" });
    expect((await t.get(id)).revert).toBeUndefined();
    expect((await press(id)).status).toBe(409);
  });

  it("does not go to a gateway of v0.1.0, which could not read the rest of the reply", async () => {
    const id = await finished();
    await press(id);
    const { id: next } = await t.proposeRaw({
      params: { to: "x@example.com" },
    });
    await t.approve(next);
    const claimed = await t.call(
      "POST",
      "/executions/claim",
      { gateway_id: GATEWAY, servers: ["mail"], wait_ms: 0 },
      t.tokens.old(),
    );
    expect(claimed).toMatchObject({
      status: 200,
      body: { actions: [{ id: next }] },
    });
    // The keys of v0.1.0's strict schema.
    expect(Object.keys(claimed.body as object).sort()).toEqual([
      "actions",
      "kill_switch",
    ]);
    // It is still there for the updated gateway.
    expect((await t.claim()).reverts).toHaveLength(1);
  });

  it("does not stop the other actions if its call cannot be read", async () => {
    const id = await finished();
    await press(id);
    await t.sql.query("update undo_calls set params_nonce = '\\x00'");
    const { id: next } = await t.proposeRaw({
      params: { to: "x@example.com" },
    });
    await t.approve(next);
    const claimed = await t.claim();
    expect(claimed.actions.map((a) => a.id)).toEqual([next]);
    expect(claimed.reverts).toBeUndefined();
    t.clock.advance(121_000);
    const again = await press(id);
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain("older data.key");
  });

  it("stays asked for if you revoke another gateway", async () => {
    const id = await finished();
    await press(id);
    // The API knows it from its first upload.
    await t.call("POST", "/policies/revisions", {
      ...{ gateway_id: OTHER_GATEWAY, policies: [], limits: [] },
    });
    expect((await t.changeGateway(OTHER_GATEWAY, "revoke")).status).toBe(200);
    expect((await t.get(id)).revert).toMatchObject({ state: "asked" });
    expect((await t.changeGateway(GATEWAY, "revoke")).status).toBe(200);
    expect((await t.get(id)).revert).toMatchObject({ state: "ready" });
  });

  it("does not block the API when many calls end at once", async () => {
    const low = { ...TRASH, risk: 1 as const };
    await t.rules({ policies: [], limits: [], manifests: [low] });
    const ids = await Promise.all(
      Array.from({ length: 40 }, async () => {
        const { id, decision } = await t.proposeRaw({
          tool: "trash",
          manifest: low,
          params: { id: ulid() },
        });
        expect(decision).toBe("ALLOW");
        return id;
      }),
    );
    const done = await Promise.all(ids.map((id) => report(id, REVERSE)));
    expect(done.map(({ status }) => status)).toEqual(ids.map(() => 200));
  });

  it("is not offered for an undo that your manifests do not name", async () => {
    const send = await t.propose({ manifests: [TRASH] });
    await t.approve(send.id);
    await t.claim();
    await report(send.id, REVERSE);
    const own = await t.proposeRaw({
      tool: "trash",
      manifest: TRASH,
      params: { id: "m1" },
    });
    await t.approve(own.id);
    await t.claim();
    await report(own.id, { tool: "delete_account", params: {} });
    for (const { id } of [send, own] as ProposeResponse[]) {
      expect((await t.get(id)).revert).toBeUndefined();
      expect((await press(id)).status).toBe(409);
    }
    expect((await t.sql.query("select 1 from undo_calls")).rowCount).toBe(0);
  });

  it("stops with the kill switch, and does not come back after it", async () => {
    const id = await finished();
    await press(id);
    await t.killSwitch(true);
    expect((await press(id)).status).toBe(409);
    await t.killSwitch(false);
    expect((await t.claim()).reverts).toBeUndefined();
    expect((await t.get(id)).revert).toMatchObject({ state: "ready" });
  });

  it("keeps the call encrypted, for 30 days, and `erase` deletes it", async () => {
    const id = await finished();
    const { rows } = await t.sql.query<{ params_ciphertext: Buffer }>(
      "select * from undo_calls",
    );
    expect(JSON.stringify(rows)).not.toContain("m1");
    expect(rows[0]!.params_ciphertext.toString()).not.toContain("m1");
    t.clock.advance(29 * day);
    await t.sweep();
    expect((await t.get(id)).revert).toBeDefined();
    t.clock.advance(day + 1);
    // Also before the sweep.
    expect((await t.get(id)).revert).toBeUndefined();
    expect((await press(id)).status).toBe(409);
    await t.sweep();
    expect((await t.sql.query("select 1 from undo_calls")).rowCount).toBe(0);

    // It waited over the date that you erase up to.
    const call = { tool: "trash", manifest: TRASH, params: { id: "m1" } };
    const next = await t.proposeRaw(call);
    t.clock.advance(1);
    const before = new Date(t.clock.now()).toISOString();
    t.clock.advance(1000);
    await t.approve(next.id);
    await t.claim();
    await report(next.id, REVERSE);
    expect((await t.get(next.id)).revert).toBeDefined();
    expect((await t.user("POST", "/data/erase", { before })).status).toBe(200);
    expect((await t.get(next.id)).revert).toBeUndefined();
  });
});
