import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { passkeyError, signInWithPasskey } from "./passkey";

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
