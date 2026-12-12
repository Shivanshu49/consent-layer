import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync(
  new URL("../public/sw.js", import.meta.url),
  "utf8",
);
const TAG = "consent-layer-waiting";
const origin = "https://localhost";

/** Run the shipped worker with a fake registration. Playwright covers the signed read. */
function worker() {
  const listeners = new Map<string, (event: unknown) => void>();
  const closed = [vi.fn(), vi.fn()];
  const getNotifications = vi.fn(({ tag }: { tag: string }) =>
    Promise.resolve(tag === TAG ? closed.map((close) => ({ tag, close })) : []),
  );
  const showNotification = vi.fn();
  const scope = {
    self: {
      location: { origin },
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

  it("keeps the notification when something waits or the read fails", async () => {
    const w = worker();
    w.waiting
      .mockResolvedValueOnce({ count: 1, newest: {} })
      .mockRejectedValueOnce(new Error("offline"));
    await w.dispatch("message");
    await w.dispatch("message");
    expect(w.waiting).toHaveBeenCalledTimes(2);
    for (const close of w.closed) expect(close).not.toHaveBeenCalled();
    expect(w.showNotification).not.toHaveBeenCalled();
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
