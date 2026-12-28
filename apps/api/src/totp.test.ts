import { describe, expect, it } from "vitest";
import { base32, fromBase32, totp, totpStep } from "./totp.js";

describe("totp", () => {
  // RFC 6238, appendix B, SHA-1, the last six of the eight digits.
  const secret = Buffer.from("12345678901234567890");
  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ])("gives the code of the RFC at %i seconds", (seconds, code) => {
    expect(totp(secret, Math.floor(seconds / 30))).toBe(code);
    expect(totpStep(secret, code, seconds * 1000)).toBe(
      Math.floor(seconds / 30),
    );
  });

  it("takes the codes beside this one, and no other", () => {
    const now = 1_800_000_000_000;
    const step = now / 30_000;
    for (const near of [-1, 0, 1])
      expect(totpStep(secret, totp(secret, step + near), now)).toBe(
        step + near,
      );
    for (const far of [-2, 2])
      expect(totpStep(secret, totp(secret, step + far), now)).toBeUndefined();
    expect(totpStep(secret, "", now)).toBeUndefined();
  });

  it("writes and reads base32", () => {
    expect(base32(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32(secret)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    for (let n = 0; n < 40; n += 1) {
      const bytes = Buffer.from(Array.from({ length: n }, (_, i) => i * 37));
      expect(fromBase32(base32(bytes)).equals(bytes)).toBe(true);
    }
    expect(() => fromBase32("M1")).toThrow("not base32");
  });
});
