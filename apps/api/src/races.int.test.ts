/**
 * The P1.4 races, against real Postgres row locks. `contend` holds an action's row lock until
 * every competing operation is queued behind it, then releases them together; each case repeats
 * that N times, alternating the queue order, and checks every action ends in exactly one
 * consistent state, with the first in the queue winning.
 */
import { type Policy, heldParamsHash } from "@consent-layer/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConflictError } from "./actions.service.js";
import {
  DELAY_SENDS,
  GATEWAY,
  OTHER_GATEWAY,
  type TestApi,
  startTestApi,
} from "../test/harness.js";

const N = 30;
let t: TestApi;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t.close());
beforeEach(() => t.reset());

const params = (i: number) => ({
  to: `r${i}@example.com`,
  subject: "Hi",
  body: `body ${i}`,
});
const approve = (id: string, i: number) =>
  t.service.approve(id, { via: "token" }, heldParamsHash(params(i))!);

const many = async (extra: { policies?: Policy[] } = {}) => {
  const list = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      t.propose({
        params: params(i),
        ...extra,
      }),
    ),
  );
  // A race about a delayed action says nothing if the API asked instead.
  const decision = extra.policies ? "DELAY" : "ASK";
  expect(list.filter((a) => a.decision !== decision)).toEqual([]);
  return list;
};
const ids = (list: { id: string }[]) => list.map((a) => a.id).sort();

/** "ok", or "conflict" when the lifecycle refused the move. */
const settle = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => "ok",
    (err: unknown) => {
      if (err instanceof ConflictError) return "conflict";
      throw err;
    },
  );

/** Alternates which op queues first, so both orders are exercised. */
const both = <T>(i: number, a: () => Promise<T>, b: () => Promise<T>) =>
  i % 2 === 0 ? [a, b] : [b, a];

async function sequentially<T, R>(
  items: T[],
  fn: (item: T, i: number) => Promise<R>,
) {
  const out: R[] = [];
  for (const [i, item] of items.entries()) out.push(await fn(item, i));
  return out;
}

describe("race: cancel at the same moment the undo timer fires", () => {
  it("every action is either cancelled (and never runs) or fired (and the cancel refused), never both", async () => {
    const staged = await many({ policies: [DELAY_SENDS] });
    t.clock.advance(120_000);
    const outcomes = await sequentially(staged, async ({ id }, i) => {
      let cancel = "";
      let fire = "";
      await t.contend(
        id,
        both(
          i,
          async () => {
            cancel = await settle(t.service.cancel(id));
          },
          async () => {
            fire = await t.service.fire(id);
          },
        ),
      );
      return { id, cancel, fire, row: await t.row(id) };
    });
    outcomes.forEach((o, i) => {
      // Even rounds queue the cancel first, odd rounds the timer.
      expect(o.cancel).toBe(i % 2 === 0 ? "ok" : "conflict");
      if (o.cancel === "ok") {
        expect(o.fire).toBe("skipped");
        expect(o.row.status).toBe("cancelled");
        expect(o.row.params_ciphertext).toBeNull();
      } else {
        expect(o.cancel).toBe("conflict");
        expect(o.fire).toBe("fired");
        expect(o.row.status).toBe("executing");
      }
    });
    const fired = outcomes.filter((o) => o.fire === "fired");
    expect(await t.claimAll()).toEqual(ids(fired));
    console.info(
      `cancel vs fire: ${N - fired.length} cancelled, ${fired.length} fired, 0 both`,
    );
  });

  it("with the sweep beside it, in any order: a cancelled action never runs, every other one runs once", async () => {
    const handedOut: string[] = [];
    const outcomes = await sequentially(
      Array.from({ length: N }),
      async (_, i) => {
        const { id, decision } = await t.propose({
          params: params(i),
          policies: [DELAY_SENDS],
        });
        expect(decision).toBe("DELAY");
        t.clock.advance(120_000);
        let cancel = "";
        const ops = [
          async () => {
            cancel = await settle(t.service.cancel(id));
            // At once: the sweep would clean up behind a cancel that forgot it.
            if (cancel === "ok")
              expect((await t.row(id)).params_ciphertext).toBeNull();
          },
          () => t.service.fire(id),
          () => t.sweep(),
        ];
        const running: Promise<unknown>[] = [];
        // Each of the three starts first in turn. In the first three rounds it also ends first, so
        // that both answers to a cancel occur in every run. After that, anyone can win.
        for (const op of [...ops.slice(i % 3), ...ops.slice(0, i % 3)]) {
          running.push(op());
          if (i < 3) await running.at(-1);
        }
        // Two processes of the gateway ask for work meanwhile, and again when all is over.
        const claims = await Promise.all([t.claimAll(), t.claimAll()]);
        await Promise.all(running);
        handedOut.push(...claims.flat(), ...(await t.claimAll()));
        return { id, cancel, row: await t.row(id) };
      },
    );
    expect(outcomes.slice(0, 3).map((o) => o.cancel)).toEqual([
      "ok",
      "conflict",
      "conflict",
    ]);
    for (const { id, cancel, row } of outcomes) {
      const times = handedOut.filter((x) => x === id).length;
      if (cancel === "ok") {
        expect(times).toBe(0);
        expect(row.status).toBe("cancelled");
        expect(row.params_ciphertext).toBeNull();
      } else {
        expect(times).toBe(1);
        expect(row.status).toBe("executing");
      }
    }
    expect(new Set(handedOut).size).toBe(handedOut.length);
    expect(await t.claimAll()).toEqual([]);
    console.info(
      `cancel vs fire vs sweep: ${N - handedOut.length} cancelled, ${handedOut.length} handed out, 0 twice`,
    );
  });
});

describe("race: approve after expiry", () => {
  it("is refused, records the expiry and drops the params", async () => {
    const { id } = await t.propose();
    t.clock.advance(3_600_000);
    const body = {
      content_hash: heldParamsHash((await t.service.params(id)).params),
    };
    const res = await t.user("POST", `/actions/${id}/approve`, body);
    expect(res).toMatchObject({
      status: 409,
      body: {
        status: "expired",
        message: "Cannot approve: the approval window has closed",
      },
    });
    const row = await t.row(id);
    expect(row.status).toBe("expired");
    expect(row.params_ciphertext).toBeNull();
    expect((await t.user("POST", `/actions/${id}/approve`, body)).status).toBe(
      409,
    );
    expect((await t.claim()).actions).toEqual([]);
  });

  it("approve racing the expiry job past the deadline: approve always loses", async () => {
    const asks = await many();
    t.clock.advance(3_600_000);
    const outcomes = await sequentially(asks, async ({ id }, i) => {
      const results = await t.contend(
        id,
        both(
          i,
          () => settle(approve(id, i)),
          async () => String(await t.service.expire(id)),
        ),
      );
      return { results, status: (await t.row(id)).status };
    });
    for (const o of outcomes) {
      expect(o.results).toContain("conflict");
      expect(o.results).not.toContain("ok");
      expect(o.status).toBe("expired");
    }
    expect(await t.claimAll()).toEqual([]);
  });

  it("approve racing the expiry job just before the deadline: approve wins, expiry is a no-op", async () => {
    const asks = await many();
    t.clock.advance(3_600_000 - 1000);
    const outcomes = await sequentially(asks, ({ id }, i) =>
      t.contend(
        id,
        both(
          i,
          () => settle(approve(id, i)),
          async () => String(await t.service.expire(id)),
        ),
      ),
    );
    for (const results of outcomes)
      expect(results.sort()).toEqual(["false", "ok"]);
    expect(await t.claimAll()).toEqual(ids(asks));
  });
});

describe("race: double execution", () => {
  it("parallel claims (two processes of one gateway) never get the same action", async () => {
    const asks = await many();
    for (const [i, { id }] of asks.entries()) await approve(id, i);
    const rounds = await Promise.all([
      t.claim(GATEWAY),
      t.claim(GATEWAY),
      t.claim(OTHER_GATEWAY), // not its actions: gets none
      t.claim(GATEWAY),
    ]);
    expect(rounds[2]?.actions).toEqual([]);
    const all = rounds.flatMap((r) => r.actions.map((x) => x.id));
    all.push(...(await t.claimAll()));
    expect(all).toHaveLength(N);
    expect(new Set(all).size).toBe(N);
    expect(all.sort()).toEqual(ids(asks));
    console.info(
      `parallel claims: ${rounds.map((r) => r.actions.length).join("+")} in one go, ${all.length} handed out, 0 twice`,
    );
  });

  it("a timer firing three times at once (duplicate jobs) moves the action once", async () => {
    const staged = await many({ policies: [DELAY_SENDS] });
    t.clock.advance(120_000);
    const results = await sequentially(staged, ({ id }) =>
      t.contend(id, [
        () => t.service.fire(id),
        () => t.service.fire(id),
        () => t.service.fire(id),
      ]),
    );
    for (const r of results)
      expect(r.sort()).toEqual(["fired", "skipped", "skipped"]);
    expect(await t.claimAll()).toEqual(ids(staged));
  });

  it("the same result reported twice at once is applied once; a finished action is never handed out again", async () => {
    const { id } = await t.propose();
    expect((await t.approve(id)).status).toBe(200);
    expect(ids((await t.claim()).actions)).toEqual([id]);
    const report = () =>
      settle(t.service.report(id, { gateway_id: GATEWAY, status: "done" }));
    expect((await t.contend(id, [report, report])).sort()).toEqual([
      "conflict",
      "ok",
    ]);
    expect((await t.get(id)).status).toBe("done");
    t.clock.advance(3_600_000);
    await t.service.sweep();
    expect((await t.get(id)).status).toBe("done");
    expect((await t.claim()).actions).toEqual([]);
  });
});

describe("race: kill switch against approve and fire", () => {
  it("approvals racing the kill switch: nothing is left that could run", async () => {
    const asks = await many();
    // The kill switch starts halfway through a burst of approvals.
    const pending: Promise<string>[] = [];
    let kill: Promise<unknown> = Promise.resolve();
    asks.forEach(({ id }, i) => {
      if (i === N / 2) kill = t.service.setKillSwitch(true);
      pending.push(settle(approve(id, i)));
    });
    const [approvals] = await Promise.all([Promise.all(pending), kill]);
    const rows = await Promise.all(asks.map(({ id }) => t.row(id)));
    rows.forEach((row, i) => {
      expect(row).toMatchObject(
        approvals[i] === "ok"
          ? {
              status: "failed",
              status_reason: "kill switch: stopped before it started",
            }
          : { status: "cancelled", status_reason: "kill switch" },
      );
      expect(row.params_ciphertext).toBeNull();
    });
    await t.killSwitch(false);
    expect(await t.claimAll()).toEqual([]);
    const won = approvals.filter((r) => r === "ok").length;
    console.info(
      `approve vs kill switch: ${won} approved then stopped, ${N - won} cancelled, 0 runnable`,
    );
  });

  it("timers racing the kill switch: nothing is left that could run", async () => {
    const staged = await many({ policies: [DELAY_SENDS] });
    t.clock.advance(120_000);
    const fires: Promise<string>[] = [];
    let kill: Promise<unknown> = Promise.resolve();
    staged.forEach(({ id }, i) => {
      if (i === N / 2) kill = t.service.setKillSwitch(true);
      fires.push(t.service.fire(id));
    });
    await Promise.all([Promise.all(fires), kill]);
    const statuses = await Promise.all(
      staged.map(async ({ id }) => (await t.row(id)).status),
    );
    expect(statuses.every((s) => s === "cancelled" || s === "failed")).toBe(
      true,
    );
    await t.killSwitch(false);
    expect(await t.claimAll()).toEqual([]);
    const stopped = statuses.filter((s) => s === "failed").length;
    console.info(
      `fire vs kill switch: ${stopped} fired then stopped, ${N - stopped} cancelled, 0 runnable`,
    );
  });
});
