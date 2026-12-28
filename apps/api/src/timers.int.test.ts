import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  DELAY_SENDS,
  SEND,
  type TestApi,
  startTestApi,
} from "../test/harness.js";

// Real BullMQ against the Redis container: the jobs, not the test, move the actions.
let t: TestApi;
beforeAll(async () => {
  t = await startTestApi({ realTimers: true, env: { askExpiryMs: 1000 } });
  await t.reset();
});
afterAll(() => t.close());

const QUICK = { ...SEND, undo_window_sec: 1 };

async function until(id: string, status: string, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if ((await t.get(id)).status === status) return;
    await sleep(100);
  }
  throw new Error(`action ${id} never became ${status}`);
}

it("the fire job moves a staged action to executing when its undo window ends", async () => {
  const { id } = await t.propose({
    manifest: QUICK,
    manifests: [QUICK],
    policies: [DELAY_SENDS],
  });
  expect((await t.get(id)).status).toBe("staged");
  await until(id, "executing");
  expect((await t.claim()).actions.map((a) => a.id)).toEqual([id]);
});

it("a cancelled action stays cancelled when its fire job runs", async () => {
  const { id } = await t.propose({
    manifest: QUICK,
    manifests: [QUICK],
    policies: [DELAY_SENDS],
    params: { to: "x@example.com", subject: "s", body: "b" },
  });
  await t.user("POST", `/actions/${id}/cancel`);
  await sleep(2000);
  expect((await t.get(id)).status).toBe("cancelled");
});

it("the expire job expires an unanswered ASK", async () => {
  const { id } = await t.propose({
    params: { to: "y@example.com", subject: "s", body: "b" },
  });
  await until(id, "expired");
  expect((await t.row(id)).params_ciphertext).toBeNull();
});
