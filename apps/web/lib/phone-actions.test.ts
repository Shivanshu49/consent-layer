import { DEVICE_HEADER, parseDeviceProof } from "@consent-layer/core/phone";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { type KeyStore, type StoredKey, createDeviceKey } from "./device";
import {
  approveWithPhone,
  denyWithPhone,
  prepareApproval,
  readParams,
} from "./phone-actions";

const ID = "01KC0000000000000000000000";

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
      () => approveWithPhone(ID, memoryStore()),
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
    const prepared = await prepareApproval(ID, await paired());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("/api/step-up");
    expect(JSON.parse(sent[0]!.init.body as string)).toEqual({
      op: "approve",
      target: ID,
    });
    expect(parseDeviceProof(header(sent[0]!.init) ?? "")).not.toBeNull();
    void prepared.run();
    expect(get).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
  });
});
