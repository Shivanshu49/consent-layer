/**
 * What a paired phone and the API sign and compare, byte for byte the same on both sides. Each
 * message carries a domain tag (`purpose`), so a signature made for one use is never valid for
 * another. Browser-safe: it imports only the canonical JSON encoder.
 */
import { canonicalJson } from "./canonical-json.js";

/** The header a phone sends with a request only its device key can sign. */
export const DEVICE_HEADER = "x-consent-device";
/** How far a request proof's time may be from the API's clock, either way. */
export const DEVICE_WINDOW_MS = 120_000;
/** How long the one-time pairing token, and so the pairing code, lasts. */
export const PAIRING_TTL_MS = 300_000;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** What the pairing code is made from: the device key and this pairing's one-time token. */
export const pairingInput = (f: { token: string; fingerprint: string }) =>
  canonicalJson({
    purpose: "consent-layer/pairing/v1",
    token: f.token,
    fingerprint: f.fingerprint,
  });

/** `XXXX-XXXX`: the first 40 bits of a hex sha256 digest, in Crockford base32. */
export function pairingCode(digestHex: string): string {
  let bits = BigInt(`0x${digestHex.slice(0, 10)}`);
  let code = "";
  for (let i = 0; i < 8; i++) {
    code = CROCKFORD[Number(bits & 31n)] + code;
    bits >>= 5n;
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** A typed code as Crockford reads it: no case, spaces or dashes; O is 0, I and L are 1. */
export const normalizePairingCode = (typed: string) =>
  typed
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");

/** A step-up: the server's single-use challenge, what it is for, and when it expires. */
export const stepUpMessage = (f: {
  challenge: string;
  op: string;
  target: string;
  content_hash: string | null;
  expires_at: string;
}) =>
  canonicalJson({
    purpose: "consent-layer/step-up/v1",
    challenge: f.challenge,
    op: f.op,
    target: f.target,
    content_hash: f.content_hash,
    expires_at: f.expires_at,
  });

/**
 * The held params a trusted display was shown (the API's `GET /actions/:id/params`, credentials
 * masked): a phone's approval names their sha256, and the API refuses it unless it is the held
 * params' own. A step-up's `content_hash` for `approve`.
 */
export const heldParamsMessage = (params: unknown) =>
  canonicalJson({
    purpose: "consent-layer/held-params/v1",
    params: params ?? null,
  });

/** One request: its method, its API path with the query, its JSON body (null for none), its time. */
export const deviceRequestMessage = (f: {
  method: string;
  path: string;
  body: unknown;
  at: number;
}) =>
  canonicalJson({
    purpose: "consent-layer/device-request/v1",
    method: f.method,
    path: f.path,
    body: f.body ?? null,
    at: f.at,
  });

export interface DeviceProof {
  /** The device key's fingerprint: lowercase hex sha256 of its SPKI. */
  key: string;
  /** Milliseconds since the epoch, by the phone's clock. */
  at: number;
  /** ECDSA P-256 SHA-256, IEEE P1363 (64 bytes), base64url. */
  signature: string;
}

export const formatDeviceProof = (p: DeviceProof) =>
  `${p.key}.${p.at}.${p.signature}`;

/** The header's three parts, or null for anything malformed. */
export function parseDeviceProof(
  header: string | undefined,
): DeviceProof | null {
  const parts = header?.split(".");
  if (parts?.length !== 3) return null;
  const [key, at, signature] = parts as [string, string, string];
  if (!/^[0-9a-f]{64}$/.test(key) || !/^\d{1,16}$/.test(at)) return null;
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) return null;
  const time = Number(at);
  return Number.isSafeInteger(time) ? { key, at: time, signature } : null;
}
