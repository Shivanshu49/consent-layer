import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseDevicePublicKey, verifyDeviceSignature } from "./device.js";

const spkiOf = (key: ReturnType<typeof generateKeyPairSync>["publicKey"]) =>
  key.export({ format: "der", type: "spki" });

describe("device keys: what a paired phone signs with", () => {
  const phone = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = spkiOf(phone.publicKey);

  it("parses a P-256 public key and fingerprints its SPKI", () => {
    const parsed = parseDevicePublicKey(spki.toString("base64url"));
    expect(parsed?.spki.equals(spki)).toBe(true);
    expect(parsed?.fingerprint).toBe(
      createHash("sha256").update(spki).digest("hex"),
    );
  });

  it("refuses any other key, and anything that is not a key", () => {
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const ed = generateKeyPairSync("ed25519");
    for (const other of [p384, rsa, ed])
      expect(
        parseDevicePublicKey(spkiOf(other.publicKey).toString("base64url")),
      ).toBeNull();
    expect(parseDevicePublicKey("not a key")).toBeNull();
    expect(parseDevicePublicKey("A".repeat(201))).toBeNull();
    expect(parseDevicePublicKey("")).toBeNull();
  });

  it("verifies a P1363 signature over the message, and nothing else", () => {
    const message = '{"purpose":"consent-layer/device-request/v1"}';
    const signature = sign("sha256", Buffer.from(message), {
      key: phone.privateKey,
      dsaEncoding: "ieee-p1363",
    });
    expect(
      verifyDeviceSignature(spki, message, signature.toString("base64url")),
    ).toBe(true);
    expect(
      verifyDeviceSignature(
        spki,
        `${message} `,
        signature.toString("base64url"),
      ),
    ).toBe(false);
    const der = sign("sha256", Buffer.from(message), phone.privateKey);
    expect(
      verifyDeviceSignature(spki, message, der.toString("base64url")),
    ).toBe(false);
    expect(verifyDeviceSignature(spki, message, "junk")).toBe(false);
  });
});
