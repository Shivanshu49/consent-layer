import { describe, expect, it } from "vitest";
import { type Passkey, describeNewPasskey } from "./enroll.js";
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
