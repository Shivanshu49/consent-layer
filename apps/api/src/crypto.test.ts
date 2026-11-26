import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { KEY_VERSION, dedupeKey, openParams, sealParams } from "./crypto.js";

const key = randomBytes(32);
const ID_A = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const ID_B = "01JABCDEFGHJKMNPQRSTVWXYZ1";
const params = { to: "bob@example.com", body: "Quarterly numbers" };

describe("held params encryption", () => {
  it("round-trips, with a fresh nonce each time and no plaintext in the ciphertext", () => {
    const one = sealParams(key, ID_A, params);
    const two = sealParams(key, ID_A, params);
    expect(one.keyVersion).toBe(KEY_VERSION);
    expect(one.paramsNonce).toHaveLength(12);
    expect(one.paramsNonce.equals(two.paramsNonce)).toBe(false);
    expect(one.paramsCiphertext.toString("utf8")).not.toContain("Quarterly");
    expect(openParams(key, ID_A, one)).toEqual(params);
  });

  it("refuses ciphertext moved to another action (AAD), a wrong key or tampering", () => {
    const sealed = sealParams(key, ID_A, params);
    expect(() => openParams(key, ID_B, sealed)).toThrow("authentication");
    expect(() => openParams(randomBytes(32), ID_A, sealed)).toThrow(
      "authentication",
    );
    const flipped = Buffer.from(sealed.paramsCiphertext);
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(() =>
      openParams(key, ID_A, { ...sealed, paramsCiphertext: flipped }),
    ).toThrow("authentication");
  });

  it("refuses an unknown key version or missing params", () => {
    const sealed = sealParams(key, ID_A, params);
    expect(() => openParams(key, ID_A, { ...sealed, keyVersion: 2 })).toThrow(
      "key version",
    );
    expect(() =>
      openParams(key, ID_A, {
        paramsCiphertext: null,
        paramsNonce: null,
        keyVersion: null,
      }),
    ).toThrow("no stored params");
  });
});

describe("dedupeKey", () => {
  it("is stable for the same call regardless of key order, and differs otherwise", () => {
    const a = dedupeKey(key, "mail", "send", { to: "x", body: "y" });
    expect(dedupeKey(key, "mail", "send", { body: "y", to: "x" })).toBe(a);
    expect(dedupeKey(key, "mail", "send", { to: "x", body: "z" })).not.toBe(a);
    expect(dedupeKey(key, "mail", "draft", { to: "x", body: "y" })).not.toBe(a);
    expect(
      dedupeKey(randomBytes(32), "mail", "send", { to: "x", body: "y" }),
    ).not.toBe(a);
  });
});
