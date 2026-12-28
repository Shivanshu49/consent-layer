import type { Manifest, ProposeResponse } from "@consent-layer/core";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DELAY_SENDS,
  GATEWAY,
  OTHER_GATEWAY,
  type TestApi,
  startTestApi,
} from "../test/harness.js";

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

const report = (id: string, undo?: object, gateway_id = GATEWAY) =>
  t.call("POST", `/actions/${id}/result`, {
    gateway_id,
    status: "done",
    ...(undo ? { undo } : {}),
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
  provenance: "user" as const,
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
    expect(await t.get(res.id)).toMatchObject({
      reverts: id,
      provenance: "user",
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
    await report(res.id, { tool: "trash", params: { id: "m1" } });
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
    expect((await t.get(id)).revert).toMatchObject({ state: "ready" });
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
    await t.sweep();
    expect((await t.get(id)).revert).toBeUndefined();

    const next = await finished();
    t.clock.advance(1);
    expect(
      (await t.user("POST", "/data/erase", { before: "now" })).status,
    ).toBe(200);
    expect((await t.get(next)).revert).toBeUndefined();
  });
});
