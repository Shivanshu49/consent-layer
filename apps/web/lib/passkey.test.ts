import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import {
  errorDetail,
  passkeyError,
  type Prepared,
  prepareRegistration,
  runPrepared,
  signInWithPasskey,
} from "./passkey";

describe("passkeyError", () => {
  it("says what happened with the passkey and what to do next", () => {
    expect(passkeyError(new DOMException("x", "NotAllowedError"))).toBe(
      "Cancelled or timed out. Try again.",
    );
    expect(passkeyError(new DOMException("x", "InvalidStateError"))).toBe(
      "This device already has a passkey for Consent Layer. Sign in with it instead.",
    );
    expect(passkeyError(new DOMException("x", "SecurityError"))).toBe(
      "This browser won't use passkeys at this address. Open the approvals app at the address in CONSENT_WEB_ORIGINS.",
    );
  });

  it("on sign-in, a refused or cancelled passkey may mean there is none for this address", () => {
    const refused = new DOMException("x", "NotAllowedError");
    expect(passkeyError(refused, "sign-in")).toBe(
      "No passkey was used. If you don't have one for this address yet, run pnpm consent:enroll.",
    );
    expect(passkeyError(refused, "add")).toBe(
      "Cancelled or timed out. Try again.",
    );
    expect(passkeyError(new DOMException("x", "AbortError"), "sign-in")).toBe(
      "Cancelled or timed out. Try again.",
    );
  });

  it("explains a browser without the WebAuthn JSON methods", async () => {
    // Node has no PublicKeyCredential at all: the same branch as a browser too old for them.
    const err: unknown = await signInWithPasskey().catch((e: unknown) => e);
    expect(passkeyError(err)).toBe(
      "This browser can't use passkeys here. Use a current Chrome, Edge, Firefox or Safari.",
    );
  });

  it("turns Better Auth's terse codes into plain steps, and passes the API's own messages on", () => {
    const code = (c: string) => passkeyError(new ApiError(400, "terse", c));
    expect(code("CHALLENGE_NOT_FOUND")).toBe(
      "The passkey request expired. Try again.",
    );
    expect(code("AUTHENTICATION_FAILED")).toBe(
      "Your passkey couldn't be verified. Try again.",
    );
    expect(code("PASSKEY_NOT_FOUND")).toBe(
      "Consent Layer doesn't know this passkey. It may have been removed: run pnpm consent:enroll to add a new one.",
    );
    expect(code("FAILED_TO_VERIFY_REGISTRATION")).toBe(
      "Your passkey couldn't be added. Try again.",
    );
    const own =
      "This passkey is not active yet: answer the question in the terminal where you ran pnpm consent:enroll, then sign in.";
    expect(passkeyError(new ApiError(401, own))).toBe(own);
  });

  it("falls back to a next step for anything else", () => {
    for (const err of [
      new Error("boom"),
      "boom",
      new DOMException("x", "UnknownError"),
    ])
      expect(passkeyError(err)).toBe(
        "Your passkey didn't work. Try again; if it keeps failing, try another browser.",
      );
  });
});

describe("errorDetail (the short reason under the message)", () => {
  it("gives the browser's own name and message for what a ceremony threw", () => {
    expect(
      errorDetail(
        new DOMException(
          "The operation is not supported.",
          "NotSupportedError",
        ),
      ),
    ).toBe("NotSupportedError: The operation is not supported.");
    expect(errorDetail(new TypeError("x.toJSON is not a function"))).toBe(
      "TypeError: x.toJSON is not a function",
    );
    expect(errorDetail("boom")).toBe("boom");
  });

  it("names what the browser is missing", async () => {
    // Node has no PublicKeyCredential at all.
    const err: unknown = await signInWithPasskey().catch((e: unknown) => e);
    expect(errorDetail(err)).toBe(
      "Unsupported: PublicKeyCredential is missing",
    );
  });

  it("gives the API's code when the API answered with an error", () => {
    expect(errorDetail(new ApiError(400, "terse", "PHONE_LINK"))).toBe(
      "API refused: PHONE_LINK",
    );
    expect(errorDetail(new ApiError(403, "words"))).toBe(
      "API refused: HTTP 403",
    );
    expect(errorDetail(new ApiError(0, "Couldn't reach"))).toBe(
      "No reply from the API",
    );
    expect(errorDetail(new ApiError(200, "unreadable"))).toBe(
      "The API's reply didn't match (HTTP 200)",
    );
  });

  it("is plain text, cut at 200 characters", () => {
    const detail = errorDetail(
      new DOMException(
        `\x1b[31mred\u202e\nnext ${"a".repeat(500)}`,
        "UnknownError",
      ),
    );
    expect(detail).toHaveLength(200);
    expect(detail.startsWith("UnknownError: red ⏎ next a")).toBe(true);
    // eslint-disable-next-line no-control-regex -- control characters are what this looks for
    expect(detail).not.toMatch(/[\x00-\x1f\u202e]/);
  });
});

describe("user activation: prepareRegistration's run() asks for the passkey before anything it awaits", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("fetches the options first; run() calls navigator.credentials.create at once", async () => {
    const sent: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        sent.push(url);
        return Promise.resolve(
          new Response(
            JSON.stringify({ challenge: "abc", user: { id: "u" } }),
            { status: 200 },
          ),
        );
      }),
    );
    const create = vi.fn(() => new Promise<never>(() => {}));
    vi.stubGlobal("navigator", { credentials: { create, get: vi.fn() } });
    vi.stubGlobal(
      "PublicKeyCredential",
      class {
        static parseRequestOptionsFromJSON = (o: unknown) => o;
        static parseCreationOptionsFromJSON = (o: unknown) => o;
      },
    );
    const prepared = await prepareRegistration("handle-1");
    expect(sent).toEqual([
      "/api/auth/passkey/generate-register-options?context=handle-1",
    ]);
    expect(prepared.madeAt).toBeLessThanOrEqual(Date.now());
    void prepared.run();
    expect(create).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
  });
});

describe("runPrepared: a cancelled passkey keeps the prepared ceremony for a minute", () => {
  afterEach(() => vi.useRealTimers());

  const failing = (err: Error): Prepared => ({
    madeAt: Date.now(),
    run: () => Promise.reject(err),
  });

  it("keeps it after a NotAllowedError and runs it again without preparing", async () => {
    const ref: { current: Prepared | null } = { current: null };
    const cancelled = failing(new DOMException("no", "NotAllowedError"));
    const prepare = vi.fn(() => Promise.resolve(cancelled));
    await expect(runPrepared(ref, prepare)).rejects.toThrow("no");
    expect(ref.current).toBe(cancelled);
    await expect(runPrepared(ref, prepare)).rejects.toThrow("no");
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("prepares again once it is more than a minute old", async () => {
    vi.useFakeTimers();
    const ref: { current: Prepared | null } = { current: null };
    const prepare = vi.fn(() =>
      Promise.resolve(failing(new DOMException("no", "NotAllowedError"))),
    );
    await expect(runPrepared(ref, prepare)).rejects.toThrow();
    vi.advanceTimersByTime(60_001);
    await expect(runPrepared(ref, prepare)).rejects.toThrow();
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it("drops it after any other error, and after it worked", async () => {
    const ref: { current: Prepared | null } = { current: null };
    await expect(
      runPrepared(ref, () => Promise.resolve(failing(new Error("api")))),
    ).rejects.toThrow("api");
    expect(ref.current).toBeNull();
    await runPrepared(ref, () =>
      Promise.resolve({ madeAt: Date.now(), run: () => Promise.resolve() }),
    );
    expect(ref.current).toBeNull();
  });

  it("runs a kept one before anything it awaits", () => {
    const run = vi.fn(() => new Promise<void>(() => {}));
    const ref = { current: { madeAt: Date.now(), run } };
    void runPrepared(ref, () => Promise.reject(new Error("not called")));
    expect(run).toHaveBeenCalledTimes(1);
  });
});
