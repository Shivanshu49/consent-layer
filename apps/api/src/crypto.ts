import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { canonicalJson } from "@consent-layer/core";

/** ponytail: one key (version 1); rotation adds a keyring keyed by this column's value. */
export const KEY_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface SealedParams {
  /** AES-256-GCM ciphertext with the 16-byte auth tag appended. */
  paramsCiphertext: Buffer;
  paramsNonce: Buffer;
  keyVersion: number;
}

/** Binds a ciphertext to its row: moved to another action, it no longer decrypts. */
const aad = (actionId: string) =>
  Buffer.from(`consent-layer/action-params/v1/${actionId}`);

/** Encrypts a held action's params with a fresh random 96-bit nonce. */
export function sealParams(
  key: Buffer,
  actionId: string,
  params: Record<string, unknown>,
): SealedParams {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(aad(actionId));
  const body = Buffer.concat([
    cipher.update(JSON.stringify(params), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return {
    paramsCiphertext: body,
    paramsNonce: nonce,
    keyVersion: KEY_VERSION,
  };
}

/** Decrypts params sealed for `actionId`. Throws (without detail) if anything does not match. */
export function openParams(
  key: Buffer,
  actionId: string,
  sealed: {
    paramsCiphertext: Buffer | null;
    paramsNonce: Buffer | null;
    keyVersion: number | null;
  },
): Record<string, unknown> {
  const { paramsCiphertext: body, paramsNonce: nonce, keyVersion } = sealed;
  if (!body || !nonce || body.length < TAG_BYTES)
    throw new Error("no stored params");
  if (keyVersion !== KEY_VERSION)
    throw new Error(`unknown key version ${keyVersion}`);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(aad(actionId));
  decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
  let json: string;
  try {
    json = Buffer.concat([
      decipher.update(body.subarray(0, body.length - TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("stored params failed authentication");
  }
  const params: unknown = JSON.parse(json);
  if (!params || typeof params !== "object" || Array.isArray(params))
    throw new Error("stored params are not an object");
  return params as Record<string, unknown>;
}

const subkey = (key: Buffer, info: string) =>
  Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), info, 32));

/** Keyed hashes of addresses, so that nobody can test an address against the database alone. */
export function recipientKeys(key: Buffer, addresses: string[]): string[] {
  const own = subkey(key, "consent-layer/recipient/v1");
  return addresses.map((address) =>
    createHmac("sha256", own).update(address).digest("base64url"),
  );
}

/**
 * Keyed hash identifying identical calls (same server, tool and params) so a retry gets the held
 * action instead of a new one. Keyed, so short params (an address) cannot be guessed from it.
 */
export function dedupeKey(
  key: Buffer,
  server: string,
  tool: string,
  params: Record<string, unknown>,
): string {
  return createHmac("sha256", subkey(key, "consent-layer/dedupe/v1"))
    .update(`${server}\n${tool}\n${canonicalJson(params)}`)
    .digest("base64url");
}
