import * as z from "zod/mini";
import { ApiError, api, plain } from "./api";

class Unsupported extends Error {
  constructor(missing: string) {
    super(`${missing} is missing`);
    this.name = "Unsupported";
  }
}

// Only what this page relies on; the browser's parse*FromJSON checks the rest.
const RequestOptions = z.looseObject({ challenge: z.string() });
const CreationOptions = z.looseObject({
  challenge: z.string(),
  user: z.looseObject({ id: z.string() }),
});

function requireSupport(): void {
  if (typeof PublicKeyCredential === "undefined")
    throw new Unsupported("PublicKeyCredential");
  for (const method of [
    "parseRequestOptionsFromJSON",
    "parseCreationOptionsFromJSON",
  ] as const)
    if (typeof PublicKeyCredential[method] !== "function")
      throw new Unsupported(`PublicKeyCredential.${method}`);
  if (typeof navigator === "undefined" || !navigator.credentials)
    throw new Unsupported("navigator.credentials");
}

function asPasskey(credential: Credential | null): PublicKeyCredential {
  if (!(credential instanceof PublicKeyCredential))
    throw new DOMException("No passkey was returned", "NotAllowedError");
  return credential;
}

/** Signs in with a passkey: resolves once the API has opened a session (its 2xx). */
export async function signInWithPasskey(): Promise<void> {
  requireSupport();
  const options = await api(
    "GET",
    "/auth/passkey/generate-authenticate-options",
    RequestOptions,
  );
  const credential = asPasskey(
    await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
    }),
  );
  await api(
    "POST",
    "/auth/passkey/verify-authentication",
    z.looseObject({ session: z.looseObject({}) }),
    { response: credential.toJSON() },
  );
}

/** Adds a passkey with an enrolment handle: resolves once the API has stored it (inactive). */
export async function addPasskey(handle: string): Promise<void> {
  requireSupport();
  const options = await api(
    "GET",
    `/auth/passkey/generate-register-options?context=${encodeURIComponent(handle)}`,
    CreationOptions,
  );
  const credential = asPasskey(
    await navigator.credentials.create({
      publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(
        options as unknown as PublicKeyCredentialCreationOptionsJSON,
      ),
    }),
  );
  await api(
    "POST",
    "/auth/passkey/verify-registration",
    z.looseObject({ id: z.string() }),
    { response: credential.toJSON() },
  );
}

// Better Auth's messages for these ("Challenge not found") never say what to do.
const CODES: Record<string, string> = {
  CHALLENGE_NOT_FOUND: "The passkey request expired. Try again.",
  AUTHENTICATION_FAILED: "Your passkey couldn't be verified. Try again.",
  PASSKEY_NOT_FOUND:
    "Consent Layer doesn't know this passkey. It may have been removed: run pnpm consent:enroll to add a new one.",
  FAILED_TO_VERIFY_REGISTRATION: "Your passkey couldn't be added. Try again.",
  PREVIOUSLY_REGISTERED:
    "This passkey is already added. Sign in with it instead.",
};

const DOM: Record<string, string> = {
  NotAllowedError: "Cancelled or timed out. Try again.",
  AbortError: "Cancelled or timed out. Try again.",
  InvalidStateError:
    "This device already has a passkey for Consent Layer. Sign in with it instead.",
  SecurityError:
    "This browser won't use passkeys at this address. Open the approvals app at the address in CONSENT_WEB_ORIGINS.",
};

/**
 * What happened, and what to do next, for anything a passkey ceremony can throw. On sign-in a
 * refusal may also mean this browser has no passkey for the address: the page can't tell.
 */
export function passkeyError(
  err: unknown,
  ceremony: "add" | "sign-in" = "add",
): string {
  if (
    ceremony === "sign-in" &&
    err instanceof DOMException &&
    err.name === "NotAllowedError"
  )
    return "No passkey was used. If you don't have one for this address yet, run pnpm consent:enroll.";
  if (err instanceof Unsupported)
    return "This browser can't use passkeys here. Use a current Chrome, Edge, Firefox or Safari.";
  if (err instanceof ApiError)
    return (err.code && CODES[err.code]) ?? err.reason;
  const dom = err instanceof DOMException ? DOM[err.name] : undefined;
  if (dom) return dom;
  return "Your passkey didn't work. Try again; if it keeps failing, try another browser.";
}

const DETAIL_MAX = 200;

/**
 * A short reason to show under the message, for whoever is debugging: what the browser threw
 * (its name and message), or the API's code. Plain text, cut at 200 characters.
 */
export function errorDetail(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 0) return "No reply from the API";
    if (err.status < 300)
      return `The API's reply didn't match (HTTP ${err.status})`;
    return plain(
      `API refused: ${err.code ?? `HTTP ${err.status}`}`,
      DETAIL_MAX,
    );
  }
  return plain(
    err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    DETAIL_MAX,
  );
}
