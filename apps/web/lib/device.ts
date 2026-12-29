import {
  DEVICE_WINDOW_MS,
  deviceRequestMessage,
  formatDeviceProof,
  pairingCode,
  pairingInput,
  stepUpMessage,
} from "@consent-layer/core/phone";

/**
 * The phone's device key: ECDSA P-256, made at pairing by this browser, with a private key that
 * can never be exported. It lives in IndexedDB (database `consent-layer`, store `device`): the
 * key under `"key"`, the time of the last request proof under `"last-at"`. The service worker
 * reads the same record (Task 7). Pairing again keeps the new key under `"pending-key"` and
 * replaces the old one only once the API takes a proof signed with the new one
 * (`confirmPendingKey`): a pairing that fails leaves the working key in place.
 */
export const DEVICE_DB = "consent-layer";
export const DEVICE_STORE = "device";

export interface StoredKey {
  privateKey: CryptoKey;
  /** Lowercase hex sha256 of the public key's SPKI. */
  fingerprint: string;
}

/** A key made at a pairing the API has not confirmed yet. */
export interface PendingKey extends StoredKey {
  madeAt: number;
}

/** Where the key is kept: IndexedDB in the browser, a Map in the unit tests. */
export interface KeyStore {
  get(): Promise<StoredKey | undefined>;
  put(k: StoredKey): Promise<void>;
  getPending(): Promise<PendingKey | undefined>;
  /** `null` drops the pending key. */
  putPending(k: PendingKey | null): Promise<void>;
  /** The time for the next request proof: `max(now, last + 1)`, kept for the next call. */
  nextAt(now: number): Promise<number>;
}

/** IndexedDB is missing or refused (private browsing): the key could not be kept. */
export class NoKeyStore extends Error {
  constructor() {
    super(
      "This browser can't keep the phone's key. Turn off private browsing, then open the link again.",
    );
    this.name = "NoKeyStore";
  }
}

/** An iPhone's Safari tab: the Home Screen app keeps its own storage. */
export class OutsideHomeScreen extends Error {
  constructor() {
    super("Add Consent Layer to your Home Screen first.");
    this.name = "OutsideHomeScreen";
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new NoKeyStore());
    let open: IDBOpenDBRequest;
    try {
      open = indexedDB.open(DEVICE_DB, 1);
    } catch {
      return reject(new NoKeyStore());
    }
    open.onupgradeneeded = () => open.result.createObjectStore(DEVICE_STORE);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(new NoKeyStore());
    open.onblocked = () => reject(new NoKeyStore());
  });
}

/** One transaction on the store; resolves with what `work` reported once it has committed. */
async function transact<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore, report: (value: T) => void) => void,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(DEVICE_STORE, mode);
      let value: T | undefined;
      work(tx.objectStore(DEVICE_STORE), (v) => (value = v));
      tx.oncomplete = () => resolve(value as T);
      tx.onerror = tx.onabort = () => reject(new NoKeyStore());
    });
  } finally {
    db.close();
  }
}

const isStoredKey = (v: unknown): v is StoredKey =>
  typeof v === "object" &&
  v !== null &&
  (v as StoredKey).privateKey instanceof CryptoKey &&
  typeof (v as StoredKey).fingerprint === "string" &&
  /^[0-9a-f]{64}$/.test((v as StoredKey).fingerprint);

/**
 * The time for the next request proof, after `last` (the one kept): `max(now, last + 1)`. A
 * `last` more than the API's window ahead of now (kept while the clock was far ahead) would have
 * every proof refused until the clock caught up: it goes back to now, and says so. public/sw.js
 * does the same.
 */
export function nextDeviceAt(last: unknown, now: number): number {
  const kept = typeof last === "number" && Number.isFinite(last) ? last : 0;
  if (kept > now + DEVICE_WINDOW_MS) {
    console.warn(
      "Consent Layer: the last request time kept on this phone was ahead of its clock; reset to now.",
    );
    return now;
  }
  return Math.max(now, kept + 1);
}

/** IndexedDB. `nextAt` reads and writes in one readwrite transaction: two tabs never share an `at`. */
export const browserStore: KeyStore = {
  get: () =>
    transact<StoredKey | undefined>("readonly", (store, report) => {
      const read = store.get("key");
      read.onsuccess = () =>
        report(isStoredKey(read.result) ? read.result : undefined);
    }),
  put: (k) =>
    transact<undefined>("readwrite", (store) => {
      store.put(k, "key");
    }),
  getPending: () =>
    transact<PendingKey | undefined>("readonly", (store, report) => {
      const read = store.get("pending-key");
      read.onsuccess = () =>
        report(
          isStoredKey(read.result) &&
            typeof (read.result as PendingKey).madeAt === "number"
            ? (read.result as PendingKey)
            : undefined,
        );
    }),
  putPending: (k) =>
    transact<undefined>("readwrite", (store) => {
      if (k) store.put(k, "pending-key");
      else store.delete("pending-key");
    }),
  nextAt: (now) =>
    transact<number>("readwrite", (store, report) => {
      const read = store.get("last-at");
      read.onsuccess = () => {
        const at = nextDeviceAt(read.result, now);
        store.put(at, "last-at");
        report(at);
      };
    }),
};

const utf8 = (text: string) => new TextEncoder().encode(text);
const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  let binary = "";
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
export const sha256hex = async (data: BufferSource | string) =>
  hex(
    await crypto.subtle.digest(
      "SHA-256",
      typeof data === "string" ? utf8(data) : data,
    ),
  );

/**
 * True in an iPhone's or iPad's Safari tab: only iOS Safari defines `navigator.standalone`, and
 * it is true only in a Home Screen app. Push reaches only the Home Screen app, which has storage
 * of its own, so a key made in the tab would never be the app's.
 */
export function iosOutsideHomeScreen(): boolean {
  if (typeof navigator === "undefined" || !("standalone" in navigator))
    return false;
  const standalone = (navigator as { standalone?: unknown }).standalone;
  const displayMode =
    typeof matchMedia === "function" &&
    matchMedia("(display-mode: standalone)").matches;
  return standalone !== true && !displayMode;
}

/**
 * A new device key, made in memory: `publicKey` (SPKI, base64url) goes to the API with the
 * pairing code; `keep()` stores it, replacing any old one, once the pairing has worked (so a used
 * link never breaks this phone's current pairing). Refuses in an iOS Safari tab, and when the
 * browser cannot keep it (checked first, before anything is sent).
 */
export async function createDeviceKey(store: KeyStore = browserStore): Promise<{
  publicKey: string;
  fingerprint: string;
  keep(): Promise<void>;
}> {
  if (iosOutsideHomeScreen()) throw new OutsideHomeScreen();
  try {
    await store.get();
  } catch {
    throw new NoKeyStore();
  }
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
  const fingerprint = await sha256hex(spki);
  return {
    publicKey: base64url(spki),
    fingerprint,
    // Pending until the API confirms the pairing (confirmPendingKey): the key in use stays.
    keep: async () => {
      try {
        await store.putPending({
          privateKey: pair.privateKey,
          fingerprint,
          madeAt: Date.now(),
        });
      } catch {
        throw new NoKeyStore();
      }
    },
  };
}

/** This browser's device key, or null (none kept, or no IndexedDB). */
export async function deviceKey(
  store: KeyStore = browserStore,
): Promise<StoredKey | null> {
  try {
    return (await store.get()) ?? null;
  } catch {
    return null;
  }
}

/** The pending key (a pairing not confirmed yet), or null. */
export async function pendingKey(
  store: KeyStore = browserStore,
): Promise<PendingKey | null> {
  try {
    return (await store.getPending()) ?? null;
  } catch {
    return null;
  }
}

/** Makes the pending key the one in use (the API took it). False with nothing pending. */
export async function promotePendingKey(
  store: KeyStore = browserStore,
): Promise<boolean> {
  const pending = await pendingKey(store);
  if (!pending) return false;
  await store.put({
    privateKey: pending.privateKey,
    fingerprint: pending.fingerprint,
  });
  await store.putPending(null);
  return true;
}

/** The code the phone shows, to type in the terminal: core's, from the token and the fingerprint. */
export async function phoneCode(
  token: string,
  fingerprint: string,
): Promise<string> {
  return pairingCode(
    await sha256hex(utf8(pairingInput({ token, fingerprint }))),
  );
}

const sign = async (key: StoredKey, message: string) =>
  base64url(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key.privateKey,
      utf8(message),
    ),
  );

/**
 * The `x-consent-device` header for one request: `body` exactly as sent (`null` for a GET, `{}`
 * for a POST without one), `path` the API path with its query (no `/api`). Null without a key.
 */
export async function deviceProof(
  method: string,
  path: string,
  body: unknown,
  now = Date.now(),
  store: KeyStore = browserStore,
  // The key to sign with: the one in use by default (a pending one to confirm it).
  signWith?: StoredKey,
): Promise<string | null> {
  const key = signWith ?? (await deviceKey(store));
  if (!key) return null;
  const at = await store.nextAt(now);
  return formatDeviceProof({
    key: key.fingerprint,
    at,
    signature: await sign(
      key,
      deviceRequestMessage({ method, path, body, at }),
    ),
  });
}

/** The device key's part of a step-up proof, or null without a key. */
export async function signStepUp(
  f: Parameters<typeof stepUpMessage>[0],
  store: KeyStore = browserStore,
): Promise<{ key: string; signature: string } | null> {
  const key = await deviceKey(store);
  if (!key) return null;
  return { key: key.fingerprint, signature: await sign(key, stepUpMessage(f)) };
}
