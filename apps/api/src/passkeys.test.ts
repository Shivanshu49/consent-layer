import { describe, expect, it } from "vitest";
import type { Passkey } from "./enroll.js";
import { formatPasskeys, passkeyCommand, removedMessage } from "./passkeys.js";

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
  activated_at: "2026-11-27T10:01:00.000Z",
  channel: "desktop",
  device_key: null,
  ...over,
});

describe("consent:passkeys", () => {
  it("remove and revoke are the same command", () => {
    expect(passkeyCommand(["remove", "pk1"])).toEqual({
      command: "remove",
      id: "pk1",
    });
    expect(passkeyCommand(["revoke", "pk1"])).toEqual(
      passkeyCommand(["remove", "pk1"]),
    );
    expect(passkeyCommand(["list"])).toEqual({ command: "list" });
    expect(passkeyCommand(["remove"])).toBeNull();
    expect(passkeyCommand([])).toBeNull();
  });

  it("lists each passkey's channel and device key", () => {
    const [phone, desktop] = formatPasskeys([
      passkey({
        channel: "phone",
        device_key: "ab12cd34ef567890" + "0".repeat(48),
      }),
      passkey({ id: "pk2" }),
    ]);
    expect(phone).toContain("phone  ab12 cd34 ef56 7890");
    expect(desktop).toContain("desktop  -");
  });

  it("says what removing took away", () => {
    expect(removedMessage("pk1", "phone", 2)).toBe(
      "Removed passkey pk1 (phone), its device key and its notifications, and ended 2 session(s): sign in again with a passkey you still trust.",
    );
    expect(removedMessage("pk2", "desktop", 1)).toBe(
      "Removed passkey pk2 (desktop) and ended 1 session(s): sign in again with a passkey you still trust.",
    );
  });
});
