import { createHash } from "node:crypto";
import {
  DEVICE_HEADER,
  heldParamsMessage,
  parseDeviceProof,
} from "@consent-layer/core/phone";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { type KeyStore, type StoredKey, createDeviceKey } from "./device";
import {
  approveWithPhone,
  denyWithPhone,
  paramsHash,
  prepareApproval,
  pushServerKey,
  pushSubscribed,
  readParams,
  subscribeToPush,
} from "./phone-actions";

const ID = "01KC0000000000000000000000";
const SHOWN = "ab".repeat(32);

/** IndexedDB's part, in memory (as in device.test.ts). */
function memoryStore(): KeyStore {
  let key: StoredKey | undefined;
  let last = 0;
  return {
    get: () => Promise.resolve(key),
    put: (k) => {
      key = k;
      return Promise.resolve();
    },
    nextAt: (now) => Promise.resolve((last = Math.max(now, last + 1))),
  };
}

async function paired(): Promise<KeyStore> {
  const store = memoryStore();
  await (await createDeviceKey(store)).keep();
  return store;
}

/** A fetch that answers every call with `body`, and keeps what was sent. */
function answering(body: unknown) {
  const sent: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init: RequestInit) => {
      sent.push({ url, init });
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
  return sent;
}

const header = (init: RequestInit) =>
  new Headers(init.headers).get(DEVICE_HEADER);

const ACTION = {
  id: ID,
  agent: "a",
  server: "mail",
  tool: "send_email",
  action: "mail.send",
  risk: 2,
  provenance: "agent",
  provenance_detail: null,
  decision: "ASK",
  rule_id: "risk_tier",
  reason: "r",
  status: "denied",
  status_reason: null,
  params_preview: {},
  created_at: null,
  execute_at: null,
  expires_at: null,
};

afterEach(() => vi.unstubAllGlobals());

describe("without a device key", () => {
  it("approving and reading params refuse with DEVICE_KEY, and nothing is sent", async () => {
    const sent = answering({});
    for (const call of [
      () => approveWithPhone(ID, SHOWN, memoryStore()),
      () => readParams(ID, memoryStore()),
    ]) {
      const err: unknown = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ status: 403, code: "DEVICE_KEY" });
    }
    expect(sent).toEqual([]);
  });

  it("denying needs no key: it is sent without a proof", async () => {
    const sent = answering(ACTION);
    await denyWithPhone(ID, { store: memoryStore() });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`/api/actions/${ID}/deny`);
    expect(header(sent[0]!.init)).toBeNull();
  });
});

describe("with a device key", () => {
  it("denying sends the request proof over the body {}, unless the page dropped the key", async () => {
    const store = await paired();
    let sent = answering(ACTION);
    await denyWithPhone(ID, { store });
    const proof = parseDeviceProof(header(sent[0]!.init) ?? "");
    expect(proof).not.toBeNull();
    sent = answering(ACTION);
    await denyWithPhone(ID, { store, proof: false });
    expect(header(sent[0]!.init)).toBeNull();
  });

  it("reading params sends the request proof", async () => {
    const sent = answering({ held: false });
    expect(await readParams(ID, await paired())).toEqual({ held: false });
    expect(sent[0]!.url).toBe(`/api/actions/${ID}/params`);
    expect(parseDeviceProof(header(sent[0]!.init) ?? "")).not.toBeNull();
  });
});

describe("the params shown", () => {
  it("are named by the sha256 of core's held-params message, as the API computes it", async () => {
    const params = { to: "bob@example.com", n: [1, { b: 2, a: 1 }] };
    const expected = createHash("sha256")
      .update(heldParamsMessage(params))
      .digest("hex");
    expect(await paramsHash(params)).toBe(expected);
    expect(await paramsHash(JSON.parse(JSON.stringify(params)))).toBe(expected);
  });
});

describe("user activation: run() asks for the passkey before anything it awaits", () => {
  it("prepareApproval gets the challenge with a proof; run() calls navigator.credentials.get at once", async () => {
    const sent = answering({
      id: "challenge-1",
      options: { challenge: "abc" },
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    });
    const get = vi.fn(() => new Promise<never>(() => {}));
    vi.stubGlobal("navigator", { credentials: { get, create: vi.fn() } });
    vi.stubGlobal(
      "PublicKeyCredential",
      class {
        static parseRequestOptionsFromJSON = (o: unknown) => o;
        static parseCreationOptionsFromJSON = (o: unknown) => o;
      },
    );
    const prepared = await prepareApproval(ID, SHOWN, await paired());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("/api/step-up");
    // The challenge names the params this page showed.
    expect(JSON.parse(sent[0]!.init.body as string)).toEqual({
      op: "approve",
      target: ID,
      content_hash: SHOWN,
    });
    expect(parseDeviceProof(header(sent[0]!.init) ?? "")).not.toBeNull();
    void prepared.run();
    expect(get).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
  });
});

describe("web push", () => {
  const ENDPOINT = "https://fcm.googleapis.com/fcm/send/x";

  it("subscribing posts exactly { endpoint } with that request's proof", async () => {
    const store = await paired();
    const sent = answering({ ok: true });
    await subscribeToPush(ENDPOINT, store);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("/api/push/subscriptions");
    expect(sent[0]!.init.method).toBe("POST");
    expect(JSON.parse(sent[0]!.init.body as string)).toEqual({
      endpoint: ENDPOINT,
    });
    expect(parseDeviceProof(header(sent[0]!.init) ?? undefined)).not.toBeNull();
  });

  it("without a device key it refuses with DEVICE_KEY before sending anything", async () => {
    const sent = answering({ ok: true });
    await expect(
      subscribeToPush(ENDPOINT, memoryStore()),
    ).rejects.toMatchObject({ code: "DEVICE_KEY" });
    expect(sent).toEqual([]);
  });

  it("asking whether this endpoint is kept sends its sha256, never the endpoint, with that request's proof", async () => {
    const store = await paired();
    const sent = answering({ subscribed: true });
    expect(await pushSubscribed(ENDPOINT, store)).toBe(true);
    const hash = Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ENDPOINT)),
    ).toString("hex");
    expect(sent[0]!.url).toBe(
      `/api/push/subscriptions/mine?endpoint_sha256=${hash}`,
    );
    expect(sent[0]!.url).not.toContain("googleapis");
    expect(sent[0]!.init.method ?? "GET").toBe("GET");
    expect(parseDeviceProof(header(sent[0]!.init) ?? undefined)).not.toBeNull();
    answering({ subscribed: false });
    expect(await pushSubscribed(ENDPOINT, store)).toBe(false);
  });

  it("asking without a device key refuses with DEVICE_KEY, nothing sent; a reply it can't read throws", async () => {
    const sent = answering({ subscribed: true });
    await expect(pushSubscribed(ENDPOINT, memoryStore())).rejects.toMatchObject(
      { code: "DEVICE_KEY" },
    );
    expect(sent).toEqual([]);
    answering({ subscribed: "yes" });
    await expect(pushSubscribed(ENDPOINT, await paired())).rejects.toThrow();
  });

  it("the API's key comes back as the bytes the browser subscribes with", async () => {
    const bytes = Uint8Array.from({ length: 65 }, (_, i) => (i * 7) % 256);
    const sent = answering({ key: Buffer.from(bytes).toString("base64url") });
    expect(await pushServerKey()).toEqual(bytes);
    expect(sent[0]!.url).toBe("/api/push/key");
  });
});
