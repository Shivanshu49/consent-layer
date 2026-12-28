import { afterEach, describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";
import { KillSwitchResponseSchema } from "@consent-layer/core";
import {
  ApiError,
  FORWARDER_MISMATCH,
  KillSwitchResultSchema,
  KillSwitchStatusSchema,
  SessionSchema,
  api,
} from "./api";

const reply = (status: number, body: string, type = "application/json") =>
  new Response(body, { status, headers: { "content-type": type } });
const stub = (impl: (url: string, init: RequestInit) => Promise<Response>) => {
  const fetch = vi.fn(impl);
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
const failure = async (promise: Promise<unknown>) => {
  const err: unknown = await promise.then(
    () => expect.unreachable("resolved"),
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  return err as ApiError;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("api", () => {
  it("keeps Zod from probing for eval, which the strict CSP would report as a violation", () => {
    expect(z.config().jitless).toBe(true);
  });

  it("calls /api<path>; a POST sends JSON with the CSRF header, a GET neither", async () => {
    const fetch = stub(() => Promise.resolve(reply(200, '{"ok":true}')));
    await api("POST", "/kill-switch", z.object({ ok: z.boolean() }), { a: 1 });
    await api("GET", "/kill-switch", z.object({ ok: z.boolean() }));
    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    const [postUrl, post] = calls[0] ?? ["", {}];
    const [, get] = calls[1] ?? ["", {}];
    expect(postUrl).toBe("/api/kill-switch");
    expect(post.method).toBe("POST");
    expect(post.body).toBe('{"a":1}');
    expect(post.headers).toMatchObject({
      "content-type": "application/json",
      "x-consent-csrf": "1",
    });
    expect(post.signal).toBeInstanceOf(AbortSignal);
    expect(get.headers).not.toHaveProperty("x-consent-csrf");
    expect(get.body).toBeUndefined();
  });

  it("returns the reply only once it passes its schema", async () => {
    stub(() => Promise.resolve(reply(200, "null")));
    expect(await api("GET", "/auth/get-session", SessionSchema)).toBeNull();
    stub(() => Promise.resolve(reply(200, '{"user":{"id":"owner"}}')));
    expect(await api("GET", "/auth/get-session", SessionSchema)).toEqual({
      user: { id: "owner" },
    });
    stub(() => Promise.resolve(reply(200, '{"kill_switch":"yes"}')));
    const err = await failure(
      api("GET", "/kill-switch", z.object({ kill_switch: z.boolean() })),
    );
    expect(err.status).toBe(200);
    expect(err.reason).toBe(
      "Consent Layer sent a reply this page can't read. Reload the page and try again.",
    );
  });

  it("names a rotated forwarder key instead of failing vaguely", async () => {
    stub(() =>
      Promise.resolve(reply(401, '{"message":"Invalid forwarder token"}')),
    );
    const err = await failure(api("GET", "/kill-switch", z.unknown()));
    expect(err).toMatchObject({ status: 401, reason: FORWARDER_MISMATCH });
    expect(FORWARDER_MISMATCH).toBe(
      "The app and the API have different versions, or different forwarder keys. Update both, and restart them.",
    );
  });

  it("says the API is unreachable for a network failure or a non-JSON 5xx (the proxy's own 500)", async () => {
    const unreachable =
      "Couldn't reach Consent Layer. Check that the API is running, then try again.";
    stub(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await failure(api("GET", "/x", z.unknown()))).toMatchObject({
      status: 0,
      reason: unreachable,
    });
    stub(() =>
      Promise.resolve(reply(500, "Internal Server Error", "text/plain")),
    );
    expect(await failure(api("GET", "/x", z.unknown()))).toMatchObject({
      status: 500,
      reason: unreachable,
    });
  });

  it("gives up after 10 seconds with status 0", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    stub(() => Promise.reject(new DOMException("timed out", "TimeoutError")));
    expect(await failure(api("GET", "/x", z.unknown()))).toMatchObject({
      status: 0,
      reason: "Consent Layer didn't answer within 10 seconds. Try again.",
    });
    expect(timeout).toHaveBeenCalledWith(10_000);
  });

  it("takes a longer timeout for a slow call, and says how long it waited", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    stub(() => Promise.reject(new DOMException("timed out", "TimeoutError")));
    expect(
      await failure(
        api("GET", "/audit/verify", z.unknown(), undefined, {
          timeoutMs: 60_000,
        }),
      ),
    ).toMatchObject({
      status: 0,
      reason: "Consent Layer didn't answer within 60 seconds. Try again.",
    });
    expect(timeout).toHaveBeenCalledWith(60_000);
  });

  it("passes on the API's own message (cut at 300 characters) and its code", async () => {
    stub(() =>
      Promise.resolve(
        reply(400, JSON.stringify({ message: "x".repeat(400), code: "C" })),
      ),
    );
    const err = await failure(api("POST", "/x", z.unknown(), {}));
    expect(err.reason).toBe(`${"x".repeat(299)}…`);
    expect(err.code).toBe("C");
  });

  it("keeps an API message as plain text, HTML and all, and cuts a long one to 300 characters", async () => {
    const html = '<img src=x onerror="alert(1)"><b>bold</b>';
    stub(() =>
      Promise.resolve(
        reply(400, JSON.stringify({ message: html + "y".repeat(5_000) })),
      ),
    );
    const err = await failure(api("POST", "/x", z.unknown(), {}));
    expect(err.reason).toHaveLength(300);
    expect(err.reason.startsWith(html)).toBe(true);
    expect(err.reason.endsWith("y…")).toBe(true);
  });

  it("cleans an API message like every other string: escapes, controls, bidi, line breaks", async () => {
    const ESC = String.fromCharCode(0x1b);
    const RLO = String.fromCharCode(0x202e);
    stub(() =>
      Promise.resolve(
        reply(
          409,
          JSON.stringify({
            message: `Cannot deny${ESC}]0;title${String.fromCharCode(7)}:\n${RLO}the action is ${ESC}[31mdenied`,
          }),
        ),
      ),
    );
    const err = await failure(api("POST", "/x", z.unknown(), {}));
    expect(err.reason).toBe("Cannot deny: ⏎ the action is denied");
  });

  it("turns a bare status message into what happened and what to do", async () => {
    for (const [status, message, reason] of [
      [401, "Unauthorized", "Your session ended. Sign in again."],
      [
        429,
        "Too Many Requests",
        "Too many attempts. Wait a minute, then try again.",
      ],
      [
        500,
        "Internal server error",
        "Consent Layer couldn't finish this. Try again; if it keeps happening, check the API's log.",
      ],
      [
        404,
        "Not Found",
        "Consent Layer refused this request (HTTP 404). Reload the page and try again.",
      ],
    ] as const) {
      stub(() =>
        Promise.resolve(
          reply(status, JSON.stringify({ message, statusCode: status })),
        ),
      );
      expect(await failure(api("GET", "/x", z.unknown()))).toMatchObject({
        status,
        reason,
      });
    }
  });
});

describe("the kill switch schemas", () => {
  // The browser cannot import core (it pulls in Node modules), so it keeps a copy.
  it("match core's KillSwitchResponseSchema field for field", () => {
    const sample = { kill_switch: true, cancelled: 1, failed: 0 };
    expect(KillSwitchResultSchema.parse(sample)).toEqual(
      KillSwitchResponseSchema.parse(sample),
    );
    expect(Object.keys(KillSwitchResultSchema.def.shape).sort()).toEqual(
      Object.keys(KillSwitchResponseSchema.shape).sort(),
    );
    for (const bad of [
      { ...sample, cancelled: 1.5 },
      { ...sample, extra: 1 },
      { kill_switch: true },
    ]) {
      expect(KillSwitchResultSchema.safeParse(bad).success).toBe(false);
      expect(KillSwitchResponseSchema.safeParse(bad).success).toBe(false);
    }
    expect(KillSwitchStatusSchema.parse({ kill_switch: false })).toEqual({
      kill_switch: false,
    });
    expect(KillSwitchStatusSchema.safeParse({ kill_switch: 1 }).success).toBe(
      false,
    );
  });
});
