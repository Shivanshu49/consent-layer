import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { errorDetail, passkeyError, signInWithPasskey } from "./passkey";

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
