import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  VAPID_INVALID,
  parseVapidKey,
  pushEndpointAllowed,
  vapidAuthorization,
  vapidPublicKey,
} from "./web-push.js";

const scalar = () =>
  Buffer.from(
    generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
      format: "jwk",
    }).d!,
    "base64url",
  );
const json = (part: string) =>
  JSON.parse(Buffer.from(part, "base64url").toString()) as Record<
    string,
    unknown
  >;
const NOW = Date.parse("2026-12-11T12:00:00Z");

describe("vapidAuthorization", () => {
  const d = scalar();
  const header = vapidAuthorization(
    "https://fcm.googleapis.com/fcm/send/abc",
    d,
    NOW,
  );
  const [, jwt = "", k = ""] = /^vapid t=([^,]+), k=(\S+)$/.exec(header) ?? [];
  const [head = "", claims = "", signature = ""] = jwt.split(".");

  it("is an ES256 JWT: header, a 64-byte P1363 signature that verifies against the public key", () => {
    expect(json(head)).toEqual({ typ: "JWT", alg: "ES256" });
    const sig = Buffer.from(signature, "base64url");
    expect(sig).toHaveLength(64);
    const pub = vapidPublicKey(d);
    const key = createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: pub.subarray(1, 33).toString("base64url"),
        y: pub.subarray(33).toString("base64url"),
      },
      format: "jwk",
    });
    expect(
      verify(
        "sha256",
        Buffer.from(`${head}.${claims}`),
        { key, dsaEncoding: "ieee-p1363" },
        sig,
      ),
    ).toBe(true);
  });

  it("claims: the endpoint's origin, at most 12 hours, the .invalid contact", () => {
    const c = json(claims);
    expect(c.aud).toBe("https://fcm.googleapis.com");
    expect(c.exp).toBeGreaterThan(NOW / 1000);
    expect(c.exp).toBeLessThanOrEqual(NOW / 1000 + 12 * 3600);
    expect(c.sub).toBe("mailto:push@consent-layer.invalid");
  });

  it("k is the 65-byte uncompressed public key", () => {
    const pub = Buffer.from(k, "base64url");
    expect(pub).toHaveLength(65);
    expect(pub[0]).toBe(4);
    expect(pub.equals(vapidPublicKey(d))).toBe(true);
  });
});

describe("parseVapidKey", () => {
  it("takes 32 bytes, base64, that are a P-256 private key", () => {
    const d = scalar();
    expect(parseVapidKey(`${d.toString("base64")}\n`).equals(d)).toBe(true);
  });

  it("refuses anything else with the one message that says how to replace it", () => {
    expect(VAPID_INVALID).toBe(
      "vapid.key is not a valid key. Run pnpm consent:setup --rotate vapid.key.",
    );
    for (const text of [
      Buffer.alloc(32, 0xff).toString("base64"),
      Buffer.alloc(32, 0).toString("base64"),
      "not base64",
      Buffer.alloc(31, 7).toString("base64"),
    ])
      expect(() => parseVapidKey(text), text).toThrow(VAPID_INVALID);
  });
});

describe("pushEndpointAllowed", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/x",
    "https://updates.push.services.mozilla.com/wpush/v2/x",
    "https://web.push.apple.com/Q",
    "https://FCM.googleapis.com/x",
    "https://fcm.googleapis.com:443/x",
  ])("allows %s", (url) => expect(pushEndpointAllowed(url)).toBe(true));

  it.each([
    "http://fcm.googleapis.com/x",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https://fcm.googleapis.com:8443/x",
    "https://evil.com/x",
    "https://fcm.googleapis.com.evil.com/x",
    "https://evil.fcm.googleapis.com/x",
    "https://fcm.googleapis.com./x",
    "https://user@fcm.googleapis.com/x",
    "https://wns2-par02p.notify.windows.com/w/",
    "not a url",
  ])("refuses %s", (url) => expect(pushEndpointAllowed(url)).toBe(false));
});
