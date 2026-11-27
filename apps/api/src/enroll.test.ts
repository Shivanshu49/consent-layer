import { describe, expect, it } from "vitest";
import {
  type Passkey,
  activates,
  activationQuestion,
  describeNewPasskey,
} from "./enroll.js";
import { providerName } from "./passkey-providers.js";
import { formatPasskeys } from "./passkeys.js";

const passkey = (over: Partial<Passkey> = {}): Passkey => ({
  id: "pk1",
  credential: "0123456789abcdef",
  name: null,
  aaguid: "fbfc3007-154e-4ecc-8c0b-6e020557d7bd",
  provider: "iCloud Keychain",
  device_type: "multiDevice",
  backed_up: true,
  transports: ["internal", "hybrid"],
  created_at: "2026-11-27T10:00:00.000Z",
  activated_at: null,
  ...over,
});

describe("providerName (what the authenticator says it is)", () => {
  it("names a few well-known providers, in any case", () => {
    expect(providerName("fbfc3007-154e-4ecc-8c0b-6e020557d7bd")).toBe(
      "iCloud Keychain",
    );
    expect(providerName("EA9B8D66-4D01-1D21-3CE4-B6B48CB575D4")).toBe(
      "Google Password Manager",
    );
  });

  it("says when there is no AAGUID or it is not one it knows", () => {
    expect(providerName(null)).toMatch(/^not reported/);
    expect(providerName("00000000-0000-0000-0000-000000000000")).toMatch(
      /^not reported/,
    );
    expect(providerName("01020304-0506-0708-0102-030405060708")).toBe(
      "not recognised",
    );
  });
});

describe("the terminal's text", () => {
  it("shows the new passkey and warns that what it reports can be faked", () => {
    const lines = describeNewPasskey(passkey()).join("\n");
    expect(lines).toContain("provider    iCloud Keychain");
    expect(lines).toContain("it can claim anything");
    expect(lines).toContain("AAGUID      fbfc3007-154e-4ecc-8c0b-6e020557d7bd");
    expect(lines).toContain("synced (multi-device), backed up");
    expect(lines).toContain("transports  internal, hybrid");
    expect(lines).toContain("no agent controls");
    expect(lines).toContain("answer N");
    expect(lines).toContain(
      "You should have just approved this with your own device",
    );
    expect(lines).not.toContain("WARNING");
  });

  it("warns loudly about an unknown authenticator, and still reminds", () => {
    for (const aaguid of [
      null,
      "00000000-0000-0000-0000-000000000000",
      "01020304-0506-0708-0102-030405060708",
    ]) {
      const lines = describeNewPasskey(passkey({ aaguid })).join("\n");
      expect(lines, String(aaguid)).toContain(
        "WARNING: Unknown authenticator. If you didn't just see your OS biometric/security-key prompt, answer N.",
      );
      expect(lines).toContain(
        "You should have just approved this with your own device",
      );
    }
  });

  it("lists passkeys as active or WAITING", () => {
    const [first, second] = formatPasskeys([
      passkey({ activated_at: "2026-11-27T10:01:00.000Z" }),
      passkey({ id: "pk2", aaguid: null, provider: "not reported" }),
    ]);
    expect(first).toMatch(/^pk1 {2}active {3}iCloud Keychain {2}fbfc3007-/);
    expect(second).toMatch(/^pk2 {2}WAITING {2}not reported {2}no AAGUID/);
    expect(formatPasskeys([])).toEqual(["No passkeys."]);
  });
});

describe("activates (what the terminal's answer does)", () => {
  const known = { aaguid: "fbfc3007-154e-4ecc-8c0b-6e020557d7bd" };
  const unknown = [
    { aaguid: null },
    { aaguid: "00000000-0000-0000-0000-000000000000" },
    { aaguid: "01020304-0506-0708-0102-030405060708" },
  ];

  it("a recognised provider: y, yes or activate; anything else deletes it", () => {
    for (const answer of ["y", "Y", " yes ", "activate"])
      expect(activates(known, answer), answer).toBe(true);
    for (const answer of ["", "n", "no", "ok", "yy", "sure"])
      expect(activates(known, answer), answer).toBe(false);
    expect(activationQuestion(known)).toBe("Activate this passkey? [y/N] ");
  });

  it("an unknown authenticator: only the word activate; y and yes delete it", () => {
    for (const p of unknown) {
      for (const answer of ["activate", " ACTIVATE "])
        expect(activates(p, answer), answer).toBe(true);
      for (const answer of [
        "y",
        "yes",
        "",
        "activat",
        "activated",
        "activate it",
      ])
        expect(activates(p, answer), answer).toBe(false);
      expect(activationQuestion(p)).toContain('Type "activate"');
    }
  });
});
