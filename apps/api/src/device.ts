import {
  DEVICE_WINDOW_MS,
  deviceRequestMessage,
  parseDeviceProof,
  consentCommand,
} from "@consent-layer/core";
import { ForbiddenException } from "@nestjs/common";
import { and, eq, isNotNull, lt } from "drizzle-orm";
import { createHash, createPublicKey, verify } from "node:crypto";
import { type Db, authPasskey, deviceRequestsSeen } from "./db.js";

/** A missing, unknown, removed, replayed or wrong device proof: the app says "Re-pair this phone". */
export const DEVICE_KEY_REFUSED = `This phone isn't paired anymore. Re-pair it: run ${consentCommand("enroll --phone")} in your terminal.`;
/** A good proof made more than two minutes from the API's clock. */
export const DEVICE_CLOCK_REFUSED =
  "Your phone's clock is more than 2 minutes off. Set date and time to automatic, then try again.";

export const deviceKeyRefused = () =>
  new ForbiddenException({ message: DEVICE_KEY_REFUSED, code: "DEVICE_KEY" });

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

/** What a request proof covers: the method, the API path with its query, the JSON body. */
export interface DeviceRequest {
  method: string;
  path: string;
  /** `null` for a GET, `{}` for a request sent without one. */
  body: unknown;
}

/**
 * Request proofs from paired phones (`x-consent-device: <fingerprint>.<at>.<signature>`): made by
 * an active phone passkey's device key over exactly this request, within DEVICE_WINDOW_MS of the
 * API's clock, and accepted once. Only after the signature verifies is the proof remembered in
 * Postgres until its window ends, so junk writes nothing; a second use is refused, here or in
 * another API process. A proof is spent even if the route then refuses the request.
 */
export class DeviceKeys {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  /** This person's phone behind a request's proof; else 403 `DEVICE_KEY` (or `DEVICE_CLOCK`). */
  async verifyRequest(
    header: string | undefined,
    req: DeviceRequest,
    userId: string,
  ): Promise<{ passkeyId: string; fingerprint: string }> {
    const proof = parseDeviceProof(header);
    if (!proof) throw deviceKeyRefused();
    const [phone] = await this.db
      .select({ id: authPasskey.id, key: authPasskey.devicePublicKey })
      .from(authPasskey)
      .where(
        and(
          eq(authPasskey.deviceKeyFingerprint, proof.key),
          eq(authPasskey.userId, userId),
          eq(authPasskey.channel, "phone"),
          isNotNull(authPasskey.activatedAt),
        ),
      );
    // A body canonical JSON cannot hold (a lone surrogate) is one no phone could have signed.
    let message: string;
    try {
      message = deviceRequestMessage({ ...req, at: proof.at });
    } catch {
      throw deviceKeyRefused();
    }
    if (
      !phone?.key ||
      !verifyDeviceSignature(
        Buffer.from(phone.key, "base64url"),
        message,
        proof.signature,
      )
    )
      throw deviceKeyRefused();
    // Only a phone that really signed this hears about its clock.
    if (Math.abs(this.now() - proof.at) > DEVICE_WINDOW_MS)
      throw new ForbiddenException({
        message: DEVICE_CLOCK_REFUSED,
        code: "DEVICE_CLOCK",
      });
    const fresh = await this.db
      .insert(deviceRequestsSeen)
      .values({
        hash: createHash("sha256")
          .update(`${proof.key}\n${message}`)
          .digest("hex"),
        expiresAt: new Date(proof.at + DEVICE_WINDOW_MS),
      })
      .onConflictDoNothing()
      .returning({ hash: deviceRequestsSeen.hash });
    if (fresh.length === 0) throw deviceKeyRefused();
    return { passkeyId: phone.id, fingerprint: proof.key };
  }

  /**
   * The minute sweep: proofs past their window (a proof that old fails the clock check anyway).
   * One whose window ends this very millisecond is kept: it could still be accepted.
   */
  async sweep(): Promise<number> {
    const gone = await this.db
      .delete(deviceRequestsSeen)
      .where(lt(deviceRequestsSeen.expiresAt, new Date(this.now())))
      .returning({ hash: deviceRequestsSeen.hash });
    return gone.length;
  }
}
