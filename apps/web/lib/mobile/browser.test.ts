import { createHash, createPublicKey, verify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import {
  createDeviceKey,
  deviceKey,
  deviceProof,
  promotePendingKey,
} from "../device";
import { type Items, createKeyStore, installBrowser, subtle } from "./browser";

const real = globalThis.crypto.subtle;
function items(): Items & { kept: Map<string, string> } {
  const kept = new Map<string, string>();
  return {
    kept,
    get: (key) => Promise.resolve(kept.get(key) ?? null),
    set: (key, value) => Promise.resolve(void kept.set(key, value)),
    remove: (key) => Promise.resolve(void kept.delete(key)),
  };
}
const spki = (publicKey: string) =>
  createPublicKey({
    key: Buffer.from(publicKey, "base64url"),
    format: "der",
    type: "spki",
  });
afterEach(() => vi.unstubAllGlobals());

describe("the parts of a browser that the mobile app brings", () => {
  it("hashes like WebCrypto", async () => {
    for (const text of ["", "abc", "ü".repeat(1000)]) {
      const data = new TextEncoder().encode(text);
      expect(Buffer.from(await subtle.digest("SHA-256", data))).toEqual(
        createHash("sha256").update(data).digest(),
      );
      // A view into a bigger buffer, and the buffer itself.
      const view = new Uint8Array([9, ...data, 9]).subarray(1, -1);
      expect(Buffer.from(await subtle.digest("SHA-256", view))).toEqual(
        Buffer.from(await real.digest("SHA-256", view)),
      );
    }
    await expect(subtle.digest("SHA-1", new Uint8Array())).rejects.toThrow();
  });

  it("makes a device key whose proofs the API accepts, and keeps it", async () => {
    vi.stubGlobal("crypto", {
      getRandomValues: globalThis.crypto.getRandomValues.bind(
        globalThis.crypto,
      ),
      subtle,
    });
    const kept = items();
    const store = createKeyStore(kept);
    const made = await createDeviceKey(store);
    expect(await deviceKey(store)).toBeNull();
    await made.keep();
    expect(await promotePendingKey(store)).toBe(true);
    // Read again by another start of the app.
    const again = createKeyStore(kept);
    expect((await deviceKey(again))?.fingerprint).toBe(made.fingerprint);
    const proof = await deviceProof("GET", "/actions", null, 5_000, again);
    const [fingerprint, at, signature] = proof!.split(".");
    expect(fingerprint).toBe(
      createHash("sha256")
        .update(Buffer.from(made.publicKey, "base64url"))
        .digest("hex"),
    );
    expect(at).toBe("5000");
    const message = `{"at":5000,"body":null,"method":"GET","path":"/actions","purpose":"consent-layer/device-request/v1"}`;
    expect(
      verify(
        "sha256",
        Buffer.from(message),
        { key: spki(made.publicKey), dsaEncoding: "ieee-p1363" },
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(true);
  });

  it("never uses the same time twice, also for calls at once", async () => {
    const store = createKeyStore(items());
    const times = await Promise.all([1, 2, 3].map(() => store.nextAt(1_000)));
    expect(times).toEqual([1_000, 1_001, 1_002]);
  });

  it("takes a damaged key for no key", async () => {
    const kept = items();
    const store = createKeyStore(kept);
    for (const value of ["", "{", "{}", '{"secret":"00","fingerprint":"x"}']) {
      kept.kept.set("device-key", value);
      expect(await deviceKey(store), value).toBeNull();
    }
  });

  it("talks to the paired computer, with its origin as a browser sends it", async () => {
    const undo = installBrowser({
      origin: () => "https://pc.tail1234.ts.net",
      authenticator: { create: vi.fn(), get: vi.fn() },
    });
    const fetched = vi.fn(() => Promise.resolve(new Response("{}")));
    vi.stubGlobal("fetch", fetched);
    const { looseObject } = await import("zod/mini");
    try {
      await api("POST", "/kill-switch", looseObject({}), { on: true });
      const [url, init] = fetched.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(url).toBe("https://pc.tail1234.ts.net/api/kill-switch");
      expect(init.headers).toMatchObject({
        origin: "https://pc.tail1234.ts.net",
        "x-consent-csrf": "1",
      });
    } finally {
      undo();
    }
    await api("GET", "/kill-switch", looseObject({}));
    expect(fetched.mock.lastCall).toEqual([
      "/api/kill-switch",
      expect.objectContaining({ headers: { accept: "application/json" } }),
    ]);
  });
});
