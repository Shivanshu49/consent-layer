import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, hexToBytes } from "@noble/hashes/utils.js";
import * as z from "zod/mini";
import { server } from "../api";
import { page } from "../command";
import { type KeyStore, type StoredKey, nextDeviceAt } from "../device";
import type { Authenticator } from "./authenticator";

/**
 * The parts of a browser that the code in `lib` uses and React Native does not have. Only what it
 * uses: everything else throws. So the mobile app has the same protocol as the web app, in the
 * same code.
 */

/** Before the 65 bytes of a P-256 public key, in the DER form that the API reads. */
const SPKI = hexToBytes("3059301306072a8648ce3d020106082a8648ce3d030107034200");

/** A private or a public key: `CryptoKey` for the code that asks. */
class Key {
  constructor(
    readonly type: "private" | "public",
    readonly bytes: Uint8Array,
  ) {}
}
const own = (key: unknown, type: Key["type"]) => {
  if (key instanceof Key && key.type === type) return key.bytes;
  throw new TypeError(`Not a ${type} key of this app`);
};
const bytesOf = (data: BufferSource) =>
  ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
const only = (what: unknown, allowed: string) => {
  const name =
    typeof what === "string" ? what : (what as { name?: unknown }).name;
  if (name !== allowed) throw new TypeError(`Only ${allowed} is here`);
};
const exact = (bytes: Uint8Array) => new Uint8Array(bytes).buffer;

/* eslint-disable @typescript-eslint/require-await -- so that an error is a rejection, as in a browser. */
export const subtle = {
  async digest(name: unknown, data: BufferSource) {
    only(name, "SHA-256");
    return exact(sha256(bytesOf(data)));
  },
  async generateKey(algorithm: unknown) {
    only(algorithm, "ECDSA");
    const secret = p256.utils.randomSecretKey();
    return {
      privateKey: new Key("private", secret),
      publicKey: new Key("public", p256.getPublicKey(secret, false)),
    };
  },
  async exportKey(format: string, key: unknown) {
    only(format, "spki");
    return exact(concatBytes(SPKI, own(key, "public")));
  },
  async sign(algorithm: unknown, key: unknown, data: BufferSource) {
    only(algorithm, "ECDSA");
    // Hashed with SHA-256, as 64 bytes: what WebCrypto gives.
    return exact(
      p256.sign(bytesOf(data), own(key, "private"), { lowS: false }),
    );
  },
};
/* eslint-enable @typescript-eslint/require-await */

/** The phone's secure storage without a question: only this app can read it. */
export interface Items {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

const Stored = z.object({
  secret: z.string().check(z.regex(/^[0-9a-f]{64}$/)),
  fingerprint: z.string().check(z.regex(/^[0-9a-f]{64}$/)),
  madeAt: z.optional(z.number()),
});

/** Where the mobile app keeps its device key. */
export function createKeyStore(items: Items): KeyStore {
  const read = async (key: string) => {
    let value: unknown;
    try {
      value = JSON.parse((await items.get(key)) ?? "null");
    } catch {
      return undefined;
    }
    const parsed = Stored.safeParse(value);
    if (!parsed.success) return undefined;
    const { secret, ...rest } = parsed.data;
    return {
      ...rest,
      privateKey: new Key(
        "private",
        hexToBytes(secret),
      ) as unknown as CryptoKey,
    };
  };
  const write = (key: string, { privateKey, ...rest }: StoredKey) =>
    items.set(
      key,
      JSON.stringify({
        ...rest,
        secret: Array.from(own(privateKey, "private"), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join(""),
      }),
    );
  let turn: Promise<unknown> = Promise.resolve();
  return {
    get: () => read("device-key"),
    put: (k) => write("device-key", k),
    getPending: async () => {
      const k = await read("device-pending");
      return k?.madeAt === undefined ? undefined : { ...k, madeAt: k.madeAt };
    },
    putPending: (k) =>
      k ? write("device-pending", k) : items.remove("device-pending"),
    // One after the other: two proofs never have the same time.
    nextAt: (now) => {
      const next = turn.then(async () => {
        const at = nextDeviceAt(Number(await items.get("last-at")), now);
        await items.set("last-at", String(at));
        return at;
      });
      turn = next.catch(() => undefined);
      return next;
    },
  };
}

/** What `navigator.credentials` gives: the JSON that the API reads. */
class Credential {
  constructor(private readonly json: unknown) {}
  toJSON() {
    return this.json;
  }
  static parseRequestOptionsFromJSON = (options: unknown) => options;
  static parseCreationOptionsFromJSON = (options: unknown) => options;
}

/**
 * Puts them in place for the whole app. Call it before the first request. It returns what takes
 * them away again, for the tests.
 */
export function installBrowser({
  origin,
  authenticator,
}: {
  origin: () => string;
  authenticator: Pick<Authenticator, "create" | "get">;
}): () => void {
  const undo: (() => void)[] = [];
  const put = (target: object, name: string, value: unknown) => {
    const before = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, {
      configurable: true,
      writable: true,
      value,
    });
    undo.unshift(() => {
      if (before) Object.defineProperty(target, name, before);
      else delete (target as Record<string, unknown>)[name];
    });
  };
  if (typeof DOMException === "undefined")
    put(
      globalThis,
      "DOMException",
      class DOMException extends Error {
        constructor(message = "", name = "Error") {
          super(message);
          this.name = name;
        }
      },
    );
  if (typeof AbortSignal.timeout !== "function")
    put(AbortSignal, "timeout", (ms: number) => {
      const controller = new AbortController();
      setTimeout(
        () => controller.abort(new DOMException("Timed out", "TimeoutError")),
        ms,
      );
      return controller.signal;
    });
  // The browser that the tests run in has it, and gives keys that createKeyStore cannot keep.
  put(crypto, "subtle", subtle);
  put(globalThis, "PublicKeyCredential", Credential);
  put(navigator, "credentials", {
    create: async ({ publicKey }: { publicKey: unknown }) =>
      new Credential(await authenticator.create(publicKey)),
    get: async ({ publicKey }: { publicKey: unknown }) =>
      new Credential(await authenticator.get(publicKey)),
  });
  put(server, "origin", origin);
  // You build this app in a checkout, so that is where you have the commands.
  put(page, "prefix", () => "pnpm consent:");
  return () => undo.forEach((step) => step());
}
