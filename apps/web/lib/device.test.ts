import {
  DEVICE_WINDOW_MS,
  deviceRequestMessage,
  pairingCode,
  pairingInput,
  parseDeviceProof,
  stepUpMessage,
} from "@consent-layer/core/phone";
import { createHash, createPublicKey, verify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type KeyStore,
  type PendingKey,
  type StoredKey,
  createDeviceKey,
  deviceKey,
  deviceProof,
  iosOutsideHomeScreen,
  nextDeviceAt,
  pendingKey,
  phoneCode,
  promotePendingKey,
  signStepUp,
} from "./device";

/** IndexedDB's part, in memory: the unit tests run WebCrypto in Node. */
function memoryStore(): KeyStore & {
  key?: StoredKey;
  pending?: PendingKey;
} {
  let last = 0;
  const store: KeyStore & { key?: StoredKey; pending?: PendingKey } = {
    get: () => Promise.resolve(store.key),
    put: (k) => {
      store.key = k;
      return Promise.resolve();
    },
    getPending: () => Promise.resolve(store.pending),
    putPending: (k) => {
      store.pending = k ?? undefined;
      return Promise.resolve();
    },
    nextAt: (now) => Promise.resolve((last = Math.max(now, last + 1))),
  };
  return store;
}

/** A store with a key in it, and the public key to check its signatures with. */
async function paired() {
  const store = memoryStore();
  const made = await createDeviceKey(store);
  await made.keep();
  await promotePendingKey(store);
  const publicKey = createPublicKey({
    key: Buffer.from(made.publicKey, "base64url"),
    format: "der",
    type: "spki",
  });
  const verifies = (message: string, signature: string) =>
    verify(
      "sha256",
      Buffer.from(message),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    );
  return { store, made, verifies };
}

afterEach(() => vi.unstubAllGlobals());

describe("the device key", () => {
  it("is P-256, kept with a private key that cannot be exported, fingerprinted by its SPKI", async () => {
    const store = memoryStore();
    const made = await createDeviceKey(store);
    // Nothing is kept until the passkey exists, and then only as pending.
    expect(store.pending).toBeUndefined();
    await made.keep();
    expect(store.key).toBeUndefined();
    expect(store.pending?.privateKey.extractable).toBe(false);
    expect(store.pending?.privateKey.usages).toEqual(["sign"]);
    expect(store.pending?.fingerprint).toBe(made.fingerprint);
    await promotePendingKey(store);
    const spki = Buffer.from(made.publicKey, "base64url");
    expect(made.fingerprint).toBe(
      createHash("sha256").update(spki).digest("hex"),
    );
    const key = createPublicKey({ key: spki, format: "der", type: "spki" });
    expect(key.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    // Exactly what Node writes back: the API compares the bytes.
    expect(key.export({ format: "der", type: "spki" }).equals(spki)).toBe(true);
    expect(await deviceKey(store)).toEqual(store.key);
  });

  it("is never made in an iPhone's Safari tab: the Home Screen app keeps its own storage", async () => {
    vi.stubGlobal("navigator", { standalone: false });
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    expect(iosOutsideHomeScreen()).toBe(true);
    const store = memoryStore();
    await expect(createDeviceKey(store)).rejects.toThrow(/Home Screen/);
    expect(store.key).toBeUndefined();
  });

  it("is made in the Home Screen app, and on browsers that are not iOS", () => {
    vi.stubGlobal("navigator", { standalone: true });
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    expect(iosOutsideHomeScreen()).toBe(false);
    vi.stubGlobal("navigator", {});
    expect(iosOutsideHomeScreen()).toBe(false);
  });

  it("an empty store gives no key, no proof and no step-up signature", async () => {
    const store = memoryStore();
    expect(await deviceKey(store)).toBeNull();
    expect(
      await deviceProof("GET", "/actions/X/params", null, 1000, store),
    ).toBeNull();
    expect(
      await signStepUp(
        {
          challenge: "c",
          op: "approve",
          target: "t",
          content_hash: null,
          expires_at: "2026-12-11T00:00:00.000Z",
        },
        store,
      ),
    ).toBeNull();
  });

  it("a store that fails is no key, never an exception", async () => {
    const broken: KeyStore = {
      get: () => Promise.reject(new Error("refused")),
      put: () => Promise.reject(new Error("refused")),
      getPending: () => Promise.reject(new Error("refused")),
      putPending: () => Promise.reject(new Error("refused")),
      nextAt: () => Promise.reject(new Error("refused")),
    };
    expect(await deviceKey(broken)).toBeNull();
    expect(await pendingKey(broken)).toBeNull();
    expect(await promotePendingKey(broken)).toBe(false);
  });
});

describe("a new pairing's key", () => {
  it("is kept as pending: the key in use stays until the pairing is confirmed, then it is replaced", async () => {
    const { store, made: old } = await paired();
    const made = await createDeviceKey(store);
    await made.keep();
    expect((await deviceKey(store))?.fingerprint).toBe(old.fingerprint);
    expect(store.pending?.fingerprint).toBe(made.fingerprint);
    expect(store.pending?.madeAt).toBeGreaterThan(0);
    expect(await promotePendingKey(store)).toBe(true);
    expect((await deviceKey(store))?.fingerprint).toBe(made.fingerprint);
    expect(store.pending).toBeUndefined();
    // Nothing pending: nothing changes.
    expect(await promotePendingKey(store)).toBe(false);
    expect((await deviceKey(store))?.fingerprint).toBe(made.fingerprint);
  });
});

describe("what the phone signs", () => {
  it("the pairing code is core's, from the token and the fingerprint", async () => {
    const fingerprint = "ab".repeat(32);
    const expected = pairingCode(
      createHash("sha256")
        .update(pairingInput({ token: "tok", fingerprint }))
        .digest("hex"),
    );
    expect(await phoneCode("tok", fingerprint)).toBe(expected);
    expect(expected).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  });

  it("a request proof is the header the API reads, over exactly this request", async () => {
    const { store, made, verifies } = await paired();
    const header = await deviceProof(
      "GET",
      "/actions/X/params",
      null,
      1000,
      store,
    );
    const proof = parseDeviceProof(header ?? undefined);
    expect(proof).toMatchObject({ key: made.fingerprint, at: 1000 });
    expect(
      verifies(
        deviceRequestMessage({
          method: "GET",
          path: "/actions/X/params",
          body: null,
          at: 1000,
        }),
        proof!.signature,
      ),
    ).toBe(true);
  });

  it("two proofs in the same millisecond, even started together, get later and later times", async () => {
    const { store } = await paired();
    const ats = (
      await Promise.all([
        deviceProof("POST", "/actions/X/deny", {}, 5000, store),
        deviceProof("POST", "/actions/X/deny", {}, 5000, store),
      ])
    ).map((h) => parseDeviceProof(h ?? undefined)?.at);
    const next = parseDeviceProof(
      (await deviceProof("POST", "/actions/X/deny", {}, 5000, store)) ??
        undefined,
    )?.at;
    expect(new Set(ats).size).toBe(2);
    expect(Math.max(...(ats as number[]))).toBeLessThan(next!);
  });

  it("the next time is max(now, last + 1), unless the last is past the API's window ahead: then now, and it says so", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = 1_800_000_000_000;
    expect(nextDeviceAt(undefined, now)).toBe(now);
    expect(nextDeviceAt("junk", now)).toBe(now);
    expect(nextDeviceAt(now - 5, now)).toBe(now);
    expect(nextDeviceAt(now, now)).toBe(now + 1);
    // A clock that went back a little: still strictly later, still inside the window.
    expect(nextDeviceAt(now + DEVICE_WINDOW_MS, now)).toBe(
      now + DEVICE_WINDOW_MS + 1,
    );
    expect(warn).not.toHaveBeenCalled();
    // Saved while the clock was far ahead (or set by hand): every proof would be refused for
    // ever. Back to now.
    expect(nextDeviceAt(now + DEVICE_WINDOW_MS + 1, now)).toBe(now);
    expect(nextDeviceAt(now + 86_400_000, now)).toBe(now);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0]?.[0])).toContain("reset to now");
    warn.mockRestore();
  });

  it("a step-up signature covers the challenge, operation, target, hash and expiry", async () => {
    const { store, made, verifies } = await paired();
    const fields = {
      challenge: "c",
      op: "approve",
      target: "01JABCDEFGHJKMNPQRSTVWXYZ0",
      content_hash: null,
      expires_at: "2026-12-11T00:02:00.000Z",
    };
    const signed = await signStepUp(fields, store);
    expect(signed?.key).toBe(made.fingerprint);
    expect(verifies(stepUpMessage(fields), signed!.signature)).toBe(true);
    expect(
      verifies(
        stepUpMessage({ ...fields, target: "other" }),
        signed!.signature,
      ),
    ).toBe(false);
  });
});
