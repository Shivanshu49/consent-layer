import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import * as z from "zod/mini";
import { base64url } from "../device";

/**
 * The mobile app's own passkey. A native app can use the phone's passkeys only for a domain that
 * Google and Apple can read, and yours is private. So the app answers as an authenticator itself:
 * one P-256 key for the one address that it is paired with.
 *
 * ponytail: the key leaves the phone's secure storage for each signature. A native module that
 * signs inside the secure hardware would keep it there.
 */

/** The phone's secure storage. */
export interface Vault {
  /**
   * What `write` stored. The phone asks for a finger or a face first, every time, and rejects
   * without it. Null: nothing is there, or the phone deleted it because a finger was added.
   */
  read(prompt: string): Promise<string | null>;
  write(value: string, prompt: string): Promise<void>;
}

/** The phone deletes the passkey if somebody adds a finger or a face. */
export class PasskeyGone extends Error {
  constructor() {
    super(
      "This app has no passkey any more. A phone deletes it if somebody adds a fingerprint or a face. Unpair this phone, then pair it again.",
    );
    this.name = "PasskeyGone";
  }
}

/** So that the terminal can name the app. It proves nothing (apps/api/src/passkey-providers.ts). */
const AAGUID = "7dc48d37cf8a48b59b10ef2f38ac7ab7";
const USER_PRESENT_AND_VERIFIED = 0x05;
const HAS_CREDENTIAL = 0x40;

const Create = z.object({
  challenge: z.string().check(z.minLength(1)),
  rp: z.object({ id: z.string() }),
  user: z.object({ id: z.string() }),
  pubKeyCredParams: z.array(z.object({ alg: z.number() })),
});
const Get = z.object({
  challenge: z.string().check(z.minLength(1)),
  rpId: z.string(),
  allowCredentials: z.optional(z.array(z.object({ id: z.string() }))),
});
const Kept = z.object({
  id: z.string().check(z.minLength(1)),
  secret: z.string().check(z.regex(/^[0-9a-f]{64}$/)),
  origin: z.string(),
  user: z.string(),
});

const refuse = (name: string, message: string) =>
  new DOMException(message, name);
/** `https://pc.ts.net:8443` is the RP `pc.ts.net`, as for a browser. */
const hostOf = (origin: string) =>
  origin.replace(/^https?:\/\//, "").replace(/:\d+$/, "");

export function createAuthenticator(vault: Vault, origin: () => string) {
  const clientData = (type: string, challenge: string) =>
    utf8ToBytes(
      JSON.stringify({ type, challenge, origin: origin(), crossOrigin: false }),
    );
  const authData = (rpId: string, flags: number, ...rest: Uint8Array[]) =>
    // The four zeros: this authenticator has no counter.
    concatBytes(
      sha256(utf8ToBytes(rpId)),
      Uint8Array.of(flags, 0, 0, 0, 0),
      ...rest,
    );
  const ownRp = (rpId: string) => {
    if (rpId !== hostOf(origin()))
      throw refuse("SecurityError", "This passkey is for another address.");
  };
  const result = <T extends object>(id: string, response: T) => ({
    id,
    rawId: id,
    type: "public-key" as const,
    authenticatorAttachment: "platform" as const,
    clientExtensionResults: {},
    response,
  });
  /** A finger or a face that did not match, or a tap on Cancel. */
  const cancelled = () => refuse("NotAllowedError", "Not confirmed.");

  return {
    /** What the phone's question says, for example "Approve gmail.send". */
    prompt: "Consent Layer",

    async create(options: unknown) {
      const { challenge, rp, user, pubKeyCredParams } = Create.parse(options);
      ownRp(rp.id);
      if (!pubKeyCredParams.some(({ alg }) => alg === -7))
        throw refuse("NotSupportedError", "This app has only ES256 keys.");
      const { secretKey, publicKey } = p256.keygen();
      const credential = p256.utils.randomSecretKey();
      const id = base64url(credential);
      await vault
        .write(
          JSON.stringify({
            id,
            secret: Array.from(secretKey, (b) =>
              b.toString(16).padStart(2, "0"),
            ).join(""),
            origin: origin(),
            user: user.id,
          } satisfies z.infer<typeof Kept>),
          this.prompt,
        )
        .catch(() => Promise.reject(cancelled()));
      const point = p256.Point.fromBytes(publicKey).toBytes(false);
      // CBOR, written out: COSE key {1: 2, 3: -7, -1: 1, -2: x, -3: y}.
      const cose = concatBytes(
        hexToBytes("a5010203262001215820"),
        point.slice(1, 33),
        hexToBytes("225820"),
        point.slice(33),
      );
      const data = authData(
        rp.id,
        USER_PRESENT_AND_VERIFIED | HAS_CREDENTIAL,
        hexToBytes(AAGUID),
        Uint8Array.of(0, credential.length),
        credential,
        cose,
      );
      return result(id, {
        clientDataJSON: base64url(clientData("webauthn.create", challenge)),
        // {"fmt": "none", "attStmt": {}, "authData": data}, whose length fits one byte.
        attestationObject: base64url(
          concatBytes(
            hexToBytes(
              "a363666d74646e6f6e656761747453746d74a068617574684461746158",
            ),
            Uint8Array.of(data.length),
            data,
          ),
        ),
        transports: ["internal"],
      });
    },

    async get(options: unknown) {
      const { challenge, rpId, allowCredentials } = Get.parse(options);
      ownRp(rpId);
      const kept = await vault
        .read(this.prompt)
        .catch(() => Promise.reject(cancelled()));
      if (kept === null) throw new PasskeyGone();
      const { id, secret, user, ...made } = Kept.parse(JSON.parse(kept));
      if (made.origin !== origin())
        throw refuse("SecurityError", "This passkey is for another address.");
      if (
        allowCredentials?.length &&
        !allowCredentials.some((c) => c.id === id)
      )
        throw refuse("NotAllowedError", "This is another passkey.");
      const data = authData(rpId, USER_PRESENT_AND_VERIFIED);
      const client = clientData("webauthn.get", challenge);
      const signature = p256.sign(
        concatBytes(data, sha256(client)),
        hexToBytes(secret),
        { lowS: false },
      );
      return result(id, {
        clientDataJSON: base64url(client),
        authenticatorData: base64url(data),
        signature: base64url(
          p256.Signature.fromBytes(signature, "compact").toBytes("der"),
        ),
        userHandle: user,
      });
    },
  };
}
export type Authenticator = ReturnType<typeof createAuthenticator>;
