import { describe, expect, it } from "vitest";
import {
  DEVICE_HEADER,
  DEVICE_WINDOW_MS,
  PAIRING_TTL_MS,
  deviceRequestMessage,
  formatDeviceProof,
  heldParamsMessage,
  normalizePairingCode,
  pairingCode,
  pairingInput,
  parseDeviceProof,
  stepUpMessage,
} from "./phone.js";

const KEY = "ab".repeat(32);
const SIG = "A".repeat(85) + "w";

describe("phone: what the phone and the API sign, byte for byte the same", () => {
  it("has the agreed header, window and pairing time", () => {
    expect(DEVICE_HEADER).toBe("x-consent-device");
    expect(DEVICE_WINDOW_MS).toBe(120_000);
    expect(PAIRING_TTL_MS).toBe(300_000);
  });

  it("makes the pairing code from the digest's first 40 bits, Crockford base32", () => {
    expect(pairingCode("0".repeat(64))).toBe("0000-0000");
    expect(pairingCode("ff".repeat(32))).toBe("ZZZZ-ZZZZ");
    expect(pairingCode("0123456789abcdef" + "0".repeat(48))).toBe("04HM-ASW9");
  });

  it("reads a typed code the forgiving Crockford way", () => {
    expect(normalizePairingCode("04hm asw9")).toBe("04HMASW9");
    expect(normalizePairingCode("O4HM-ASW9")).toBe("04HMASW9");
    expect(normalizePairingCode("i1L-")).toBe("111");
  });

  it("binds the pairing input to the token as well as the key", () => {
    const a = pairingInput({ token: "t1", fingerprint: KEY });
    expect(a).toContain('"consent-layer/pairing/v1"');
    expect(a).toBe(pairingInput({ fingerprint: KEY, token: "t1" }));
    expect(a).not.toBe(pairingInput({ token: "t2", fingerprint: KEY }));
  });

  it("signs the step-up challenge with its domain tag, target and expiry", () => {
    const fields = {
      challenge: "c",
      op: "approve",
      target: "01JD0000000000000000000000",
      content_hash: null,
      expires_at: "2026-12-11T10:02:00.000Z",
    };
    const m = stepUpMessage(fields);
    expect(m).toContain('"consent-layer/step-up/v1"');
    expect(m).toContain('"2026-12-11T10:02:00.000Z"');
    expect(m).toContain('"01JD0000000000000000000000"');
    expect(m).toBe(
      stepUpMessage({
        expires_at: fields.expires_at,
        content_hash: null,
        target: fields.target,
        op: "approve",
        challenge: "c",
      }),
    );
    expect(m).not.toBe(stepUpMessage({ ...fields, content_hash: "" }));
  });

  it("signs a request with its domain tag, path and body", () => {
    const get = { method: "GET", path: "/actions/A/params", body: null, at: 1 };
    const m = deviceRequestMessage(get);
    expect(m).toContain('"consent-layer/device-request/v1"');
    expect(m).not.toBe(deviceRequestMessage({ ...get, body: {} }));
    expect(m).not.toBe(
      deviceRequestMessage({ ...get, path: "/actions/B/params" }),
    );
  });

  it("round-trips a proof header and refuses anything malformed", () => {
    const proof = { key: KEY, at: 1_765_000_000_000, signature: SIG };
    expect(parseDeviceProof(formatDeviceProof(proof))).toEqual(proof);
    expect(parseDeviceProof(`${KEY.slice(1)}.1000.${SIG}`)).toBeNull();
    expect(parseDeviceProof(`${KEY}.1e3.${SIG}`)).toBeNull();
    expect(parseDeviceProof(`${KEY}.1000.${SIG.slice(1)}`)).toBeNull();
    expect(parseDeviceProof(`${KEY}.1000.${SIG}.x`)).toBeNull();
    expect(parseDeviceProof(undefined)).toBeNull();
  });

  it("names the held params the phone was shown, keys in any order, under its own purpose", () => {
    const a = heldParamsMessage({
      to: "bob@example.com",
      n: 1,
      list: [2, { b: 1, a: 0 }],
    });
    expect(a).toBe(
      '{"params":{"list":[2,{"a":0,"b":1}],"n":1,"to":"bob@example.com"},"purpose":"consent-layer/held-params/v1"}',
    );
    expect(
      heldParamsMessage({
        list: [2, { a: 0, b: 1 }],
        n: 1,
        to: "bob@example.com",
      }),
    ).toBe(a);
    // What the phone parsed back from the API's JSON names the same params.
    expect(
      heldParamsMessage(JSON.parse(JSON.stringify({ x: "é\u2028" }))),
    ).toBe(heldParamsMessage({ x: "é\u2028" }));
    expect(heldParamsMessage(undefined)).toBe(heldParamsMessage(null));
  });
});
