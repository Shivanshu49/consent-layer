import { command } from "./command";
import * as z from "zod/mini";
import type { Approvals } from "./actions";
import { ApiError, api, plain } from "./api";

export class Unsupported extends Error {
  constructor(missing: string) {
    super(`${missing} is missing`);
    this.name = "Unsupported";
  }
}

// Only what this page relies on; the browser's parse*FromJSON checks the rest.
export const RequestOptions = z.looseObject({ challenge: z.string() });
const CreationOptions = z.looseObject({
  challenge: z.string(),
  user: z.looseObject({ id: z.string() }),
});

export function requireSupport(): void {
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

export function asPasskey(credential: Credential | null): PublicKeyCredential {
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

/** Ends the session. */
export const signOut = () => api("POST", "/auth/sign-out", z.looseObject({}));

/**
 * A passkey ceremony whose requests are done: `run()` asks for the passkey before its first
 * await, so a tap that calls it still counts as the user's (Safari on iOS 16.4–17.3 refuses
 * `create()`/`get()` once a tap's activation is lost to awaits). `madeAt` lets a page reuse it
 * for a retry while the challenge is fresh.
 */
export interface Prepared {
  /** If it gives something, nothing is decided yet: more people must approve. */
  run(): Promise<Approvals | void>;
  madeAt: number;
}

/**
 * How long a page may reuse a Prepared after a cancelled passkey: its challenge is unused, and a
 * minute is inside Better Auth's challenge lifetime and the step-up's 2 minutes.
 */
const PREPARED_FOR_MS = 60_000;

/**
 * Runs `ref`'s Prepared, or a new one from `prepare` when there is none or it is more than a
 * minute old. A kept one runs before anything is awaited, so a retry asks for the passkey straight
 * from the tap. Kept only after a cancelled passkey (NotAllowedError); dropped otherwise.
 */
export async function runPrepared(
  ref: { current: Prepared | null },
  prepare: () => Promise<Prepared>,
): Promise<Approvals | void> {
  if (!ref.current || Date.now() - ref.current.madeAt > PREPARED_FOR_MS)
    ref.current = await prepare();
  try {
    const more = await ref.current.run();
    ref.current = null;
    return more;
  } catch (err) {
    if (!(err instanceof DOMException && err.name === "NotAllowedError"))
      ref.current = null;
    throw err;
  }
}

/** The register options for an enrolment handle; run() adds the passkey (stored inactive). */
export async function prepareRegistration(handle: string): Promise<Prepared> {
  requireSupport();
  const options = await api(
    "GET",
    `/auth/passkey/generate-register-options?context=${encodeURIComponent(handle)}`,
    CreationOptions,
  );
  return {
    madeAt: Date.now(),
    run: async () => {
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
    },
  };
}

/** Adds a passkey with an enrolment handle: resolves once the API has stored it (inactive). */
export async function addPasskey(handle: string): Promise<void> {
  await (await prepareRegistration(handle)).run();
}

// Better Auth's messages for these ("Challenge not found") never say what to do.
const CODES: Record<string, string> = {
  CHALLENGE_NOT_FOUND: "The passkey request expired. Try again.",
  AUTHENTICATION_FAILED: "Your passkey couldn't be verified. Try again.",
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
    return `No passkey was used. If you don't have one for this address yet, run ${command("enroll")}.`;
  if (err instanceof Unsupported)
    return "This browser can't use passkeys here. Use a current Chrome, Edge, Firefox or Safari.";
  if (err instanceof ApiError && err.code === "PASSKEY_NOT_FOUND")
    return `Consent Layer doesn't know this passkey. It may have been removed: run ${command("enroll")} to add a new one.`;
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
