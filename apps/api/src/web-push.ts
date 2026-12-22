import {
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import { parseKey, consentCommand } from "@consent-layer/core";

export const VAPID_INVALID = `vapid.key is not a valid key. Run ${consentCommand("setup --rotate vapid.key")}.`;

/** The push services the phone's browsers use. Anything else would be the API calling out to wherever a session says. */
export const PUSH_HOSTS: ReadonlySet<string> = new Set([
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
]);

/** https on port 443 to exactly one of PUSH_HOSTS, no user or password. */
export function pushEndpointAllowed(endpoint: string): boolean {
  const url = URL.parse(endpoint);
  return (
    url !== null &&
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    PUSH_HOSTS.has(url.hostname)
  );
}

/** vapid.key's text as a P-256 private key (32 bytes, base64); anything else is VAPID_INVALID. */
export function parseVapidKey(text: string): Buffer {
  try {
    const d = parseKey("vapid.key", text);
    createECDH("prime256v1").setPrivateKey(d);
    return d;
  } catch {
    throw new Error(VAPID_INVALID);
  }
}

/** A new vapid.key's text: a P-256 private key, 32 bytes, base64. */
export const newVapidKey = (): string =>
  Buffer.from(
    generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
      format: "jwk",
    }).d!,
    "base64url",
  ).toString("base64");

/** The 65-byte uncompressed public key: the phone's `applicationServerKey` and the header's `k`. */
export function vapidPublicKey(d: Buffer): Buffer {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(d);
  return ecdh.getPublicKey();
}

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** RFC 8292: `vapid t=<ES256 JWT for the endpoint's origin, 12 hours>, k=<public key>`. */
export function vapidAuthorization(
  endpoint: string,
  d: Buffer,
  now: number,
): string {
  const pub = vapidPublicKey(d);
  const key = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: d.toString("base64url"),
      x: pub.subarray(1, 33).toString("base64url"),
      y: pub.subarray(33).toString("base64url"),
    },
    format: "jwk",
  });
  const unsigned = `${b64({ typ: "JWT", alg: "ES256" })}.${b64({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: "mailto:push@consent-layer.invalid",
  })}`;
  const signature = sign("sha256", Buffer.from(unsigned), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${unsigned}.${signature.toString("base64url")}, k=${pub.toString("base64url")}`;
}
