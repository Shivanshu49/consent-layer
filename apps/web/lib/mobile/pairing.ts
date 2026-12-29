import { api } from "../api";
import { type KeyStore, createDeviceKey, phoneCode } from "../device";
import { Redeemed, grouped } from "../pairing";
import { addPasskey } from "../passkey";

const HTTPS =
  /^(https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?(?::\d{1,5})?)\/pair#([A-Za-z0-9_-]{43})$/;
const LOCAL = /^(http:\/\/localhost:\d{1,5})\/pair#([A-Za-z0-9_-]{43})$/;

/** The address and the code in a pairing link, or null. `localhost` only for a test build. */
export function readLink(
  text: string,
  local = false,
): { origin: string; code: string } | null {
  const link = text.trim();
  if (link.length > 400) return null;
  const [, origin, code] =
    (HTTPS.exec(link) ?? (local && LOCAL.exec(link))) || [];
  return origin && code ? { origin, code } : null;
}

/**
 * Pairs this phone: each call goes on where the last one stopped, because the code of a link
 * counts once. Gives the code to type in the terminal.
 */
export function pairWith(code: string, store: KeyStore): () => Promise<string> {
  let made: Awaited<ReturnType<typeof createDeviceKey>> | undefined;
  let opened: { handle: string; pairing_token: string } | undefined;
  let added = false;
  return async () => {
    made ??= await createDeviceKey(store);
    opened ??= await api("POST", "/enrollments/redeem", Redeemed, {
      code,
      device_key: made.publicKey,
    });
    if (!added) await addPasskey(opened.handle);
    added = true;
    await made.keep();
    return grouped(await phoneCode(opened.pairing_token, made.fingerprint));
  };
}
