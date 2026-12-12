import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync(
  new URL("../public/sw.js", import.meta.url),
  "utf8",
);
const TAG = "consent-layer-waiting";
const origin = "https://localhost";
const id = "01KC0000000000000000000000";

/** Run the shipped worker with a fake registration. Playwright covers the signed read. */
function worker() {
  const listeners = new Map<string, (event: unknown) => void>();
  const closed = [vi.fn(), vi.fn()];
  const shown = closed.map((close) => ({
    tag: TAG,
    close,
    body: "1 action waiting",
    data: { url: `/approvals/${id}` },
  }));
  const getNotifications = vi.fn(({ tag }: { tag: string }) =>
    Promise.resolve(tag === TAG ? shown : []),
  );
  const showNotification = vi.fn();
  const scope = {
    self: {
      location: { origin },
      clients: { claim: vi.fn().mockResolvedValue(undefined) },
      registration: { getNotifications, showNotification },
      addEventListener: (name: string, handler: (event: unknown) => void) =>
        listeners.set(name, handler),
    },
    waiting: vi.fn(),
  };
  runInNewContext(source, scope);
  const waiting = vi.fn().mockResolvedValue({ count: 0, newest: null });
  scope.waiting = waiting;
  const dispatch = (name: string) => {
    const promises: Promise<void>[] = [];
    listeners.get(name)?.({
      type: name,
      data: "check-waiting",
      origin,
      waitUntil: (done: Promise<void>) => promises.push(done),
    });
    return Promise.all(promises);
  };
  return { closed, getNotifications, showNotification, waiting, dispatch };
}

describe("the phone notification", () => {
  it("on open, closes every notification with our tag when nothing waits, without a push", async () => {
    const w = worker();
    await w.dispatch("message");
    expect(w.getNotifications).toHaveBeenCalledWith({ tag: TAG });
    for (const close of w.closed) expect(close).toHaveBeenCalledOnce();
    expect(w.showNotification).not.toHaveBeenCalled();
  });

  it("checks on activation in case an older worker ignored the opening check", async () => {
    const w = worker();
    await w.dispatch("activate");
    for (const close of w.closed) expect(close).toHaveBeenCalledOnce();
    expect(w.showNotification).not.toHaveBeenCalled();
  });

  it("leaves a current or dismissed notification alone and keeps it on a failed read", async () => {
    const w = worker();
    w.waiting
      .mockResolvedValueOnce({ count: 1, newest: { id } })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ count: 2, newest: { id } });
    await w.dispatch("message");
    await w.dispatch("message");
    w.getNotifications.mockResolvedValueOnce([]);
    await w.dispatch("message");
    expect(w.waiting).toHaveBeenCalledTimes(3);
    for (const close of w.closed) expect(close).not.toHaveBeenCalled();
    expect(w.showNotification).not.toHaveBeenCalled();
  });

  it("silently updates the destination even when the count stays at one", async () => {
    const w = worker();
    const next = "01KC0000000000000000000001";
    w.waiting.mockResolvedValueOnce({ count: 1, newest: { id: next } });
    await w.dispatch("message");
    expect(w.showNotification).toHaveBeenCalledTimes(1);
    expect(w.showNotification).toHaveBeenCalledWith(
      "Consent Layer",
      expect.objectContaining({
        tag: TAG,
        body: "1 action waiting",
        silent: true,
        renotify: false,
        data: { url: `/approvals/${next}` },
      }),
    );
  });

  it("a push always shows a notification, silent at zero", async () => {
    const w = worker();
    await w.dispatch("push");
    expect(w.showNotification).toHaveBeenCalledWith(
      "Consent Layer",
      expect.objectContaining({
        tag: TAG,
        body: "Nothing is waiting",
        silent: true,
        renotify: false,
        data: { url: "/" },
      }),
    );
  });

  it("finishes an earlier push before clearing the last approval", async () => {
    const w = worker();
    let release!: () => void;
    const read = new Promise<void>((resolve) => {
      release = resolve;
    });
    w.waiting.mockReturnValueOnce(
      read.then(() => ({ count: 1, newest: { agent: "/private" } })),
    );
    const push = w.dispatch("push");
    const opened = w.dispatch("message");
    release();
    await Promise.all([push, opened]);
    expect(w.showNotification).toHaveBeenCalledWith(
      "Consent Layer",
      expect.objectContaining({ body: "1 action waiting" }),
    );
    expect(w.showNotification).toHaveBeenCalledBefore(w.closed[0]!);
  });
});
