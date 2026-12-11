import { createHash, createPublicKey, verify } from "node:crypto";

/**
 * A phone's device key, as it sends it when it redeems a pairing link: an ECDSA P-256 public key,
 * SPKI DER in base64url. Anything else (another curve or algorithm, a key in another encoding,
 * junk, over 200 characters) is null. The bytes must be exactly what Node would write back, so the
 * fingerprint is the sha256 of what the browser exported, as the phone computes it too.
 */
export function parseDevicePublicKey(
  b64url: string,
): { spki: Buffer; fingerprint: string } | null {
  if (b64url.length > 200 || !/^[A-Za-z0-9_-]+$/.test(b64url)) return null;
  const der = Buffer.from(b64url, "base64url");
  try {
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    if (
      key.asymmetricKeyType !== "ec" ||
      key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
    )
      return null;
    const spki = key.export({ format: "der", type: "spki" });
    if (!spki.equals(der)) return null;
    return {
      spki,
      fingerprint: createHash("sha256").update(spki).digest("hex"),
    };
  } catch {
    return null;
  }
}

/**
 * A device key's signature over `message`: ECDSA SHA-256 in IEEE P1363 form (64 bytes, what
 * WebCrypto makes), base64url. False for anything else, never an exception.
 */
export function verifyDeviceSignature(
  spki: Buffer,
  message: string,
  signature: string,
): boolean {
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try {
    return verify(
      "sha256",
      Buffer.from(message),
      {
        key: createPublicKey({ key: spki, format: "der", type: "spki" }),
        dsaEncoding: "ieee-p1363",
      },
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}
