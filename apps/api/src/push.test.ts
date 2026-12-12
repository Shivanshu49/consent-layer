import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditLog } from "./audit.js";
import type { Db } from "./db.js";
import { Push } from "./push.js";
import { newVapidKey, parseVapidKey } from "./web-push.js";

/** The rows returned by the atomic claim. Postgres runs the claim in push.int.test.ts. */
function setup() {
  vi.useFakeTimers();
  const returning = vi.fn();
  const db = {
    update: () => db,
    set: () => db,
    where: () => db,
    select: () => db,
    from: () => db,
    returning,
  };
  const send = vi.fn().mockResolvedValue({ status: 201 });
  const push = new Push(
    db as unknown as Db,
    {} as AuditLog,
    parseVapidKey(newVapidKey()),
    3600,
    Date.now,
    send,
  );
  const row = {
    endpoint: "https://fcm.googleapis.com/example",
    lastSentAt: new Date(),
    pending: false,
  };
  return { returning, send, push, row };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("trailing pushes", () => {
  it("sends once at the first window's end even without another change", async () => {
    const { returning, send, push, row } = setup();
    returning
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([{ ...row, pending: true }])
      .mockResolvedValueOnce([{ ...row, pending: true }])
      .mockResolvedValueOnce([row]);
    push.notify();
    await vi.advanceTimersByTimeAsync(3_000);
    push.notify();
    await vi.advanceTimersByTimeAsync(5_000);
    push.notify();
    await vi.advanceTimersByTimeAsync(6_999);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(returning).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not wake up again without a change", async () => {
    const { returning, send, push, row } = setup();
    returning.mockResolvedValue([row]);
    push.notify();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(returning).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });

  it("wakes at each subscription's deadline and stops when the API closes", async () => {
    const { returning, send, push, row } = setup();
    const early = {
      ...row,
      endpoint: "https://fcm.googleapis.com/early",
      lastSentAt: new Date(Date.now() - 10_000),
    };
    const later = { ...row, pending: true };
    returning
      .mockResolvedValueOnce([later, { ...early, pending: true }])
      .mockResolvedValueOnce([later, early])
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([
        { ...later, lastSentAt: new Date(Date.now() + 15_000) },
      ]);
    await push.resume();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toBe(early.endpoint);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0]).toBe(row.endpoint);
    await push.resume();
    push.close();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(returning).toHaveBeenCalledTimes(4);
  });
});
