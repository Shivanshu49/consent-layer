/**
 * A few well-known passkey providers by AAGUID, to name a new passkey in the terminal. The
 * authenticator reports its AAGUID itself (attestation "none"), so this names what it claims to
 * be; it proves nothing. The real check is that you just created exactly this passkey yourself.
 * The community list (passkeydeveloper/passkey-authenticator-aaguids) is not vendored: it has no
 * licence and is being retired. FIDO MDS is the authoritative source (backlog).
 */
// A Map, never a plain object: a lookup must not find Object.prototype's own keys (`constructor`).
const PROVIDERS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4": "Google Password Manager",
    "adce0002-35bc-c60a-648b-0b25f1f05503": "Chrome on Mac",
    "08987058-cadc-4b81-b6e1-30de50dcbe96": "Windows Hello",
    "9ddd1817-af5a-4672-a2b9-3e3dd95000a9": "Windows Hello",
    "6028b017-b1d4-4c02-b4b3-afcdafc96bb2": "Windows Hello",
    "fbfc3007-154e-4ecc-8c0b-6e020557d7bd": "iCloud Keychain",
    "dd4ec289-e01d-41c9-bb89-70fa845d4bf2": "iCloud Keychain (Managed)",
    "bada5566-a7aa-401f-bd96-45619a55120d": "1Password",
    "d548826e-79b4-db40-a3d8-11116f7e8349": "Bitwarden",
    "531126d6-e717-415c-9320-3d9aa6981239": "Dashlane",
    "b84e4048-15dc-4dd0-8640-f4f60813c8af": "NordPass",
    "0ea242b4-43c4-4a1b-8b17-dd6d0b6baec6": "Keeper",
    // Ours (apps/web/lib/mobile/authenticator.ts).
    "7dc48d37-cf8a-48b5-9b10-ef2f38ac7ab7": "Consent Layer app",
  }),
);

const NONE = "00000000-0000-0000-0000-000000000000";

/** The provider's name if the AAGUID is one of the table's; undefined for none or any other. */
export function knownProvider(
  aaguid: string | null | undefined,
): string | undefined {
  return aaguid ? PROVIDERS.get(aaguid.toLowerCase()) : undefined;
}

/** What the authenticator says it is, in words. */
export function providerName(aaguid: string | null | undefined): string {
  if (!aaguid || aaguid === NONE)
    return "not reported (a security key, a browser that hides it, or a software authenticator)";
  return knownProvider(aaguid) ?? "not recognised";
}
