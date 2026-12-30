import { createHash } from "node:crypto";
import {
  DEVICE_HEADER,
  heldParamsMessage,
  parseDeviceProof,
} from "@consent-layer/core/phone";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import {
  type KeyStore,
  type PendingKey,
  type StoredKey,
  createDeviceKey,
  deviceKey,
  promotePendingKey,
} from "./device";
import {
  approveWithPhone,
  confirmPendingKey,
  askRevert,
  denyWithPhone,
  paramsHash,
  prepareApproval,
  prepareChange,
  pushServerKey,
  pushSubscribed,
  readParams,
  subscribeToPush,
} from "./phone-actions";
import { runPrepared } from "./passkey";

const ID = "01KC0000000000000000000000";
const SHOWN = "ab".repeat(32);
/** The confirmed revision that the page compared with. */
const OTHER = "01KC0000000000000000000001";

/** IndexedDB's part, in memory (as in device.test.ts). */
function memoryStore(): KeyStore {
  let key: StoredKey | undefined;
  let pending: PendingKey | undefined;
  let last = 0;
  return {
    get: () => Promise.resolve(key),
    put: (k) => {
      key = k;
      return Promise.resolve();
    },
    getPending: () => Promise.resolve(pending),
    putPending: (k) => {
      pending = k ?? undefined;
      return Promise.resolve();
    },
    nextAt: (now) => Promise.resolve((last = Math.max(now, last + 1))),
  };
}

/** A store whose pairing the API confirmed. */
async function paired(): Promise<KeyStore> {
  const store = memoryStore();
  await (await createDeviceKey(store)).keep();
  await promotePendingKey(store);
  return store;
}

/** A fetch that answers every call with this status and body, and keeps what was sent. */
function replying(status: number, body: unknown) {
  const sent: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init: RequestInit) => {
      sent.push({ url, init });
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
  return sent;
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

  it("a blocked service worker cannot turn a successful denial into an error", async () => {
    const sent = answering(ACTION);
    vi.stubGlobal("navigator", {
      get serviceWorker() {
        throw new DOMException("Blocked by browser settings", "SecurityError");
      },
    });
    await expect(
      denyWithPhone(ID, { store: memoryStore() }),
    ).resolves.toBeUndefined();
    expect(sent).toHaveLength(1);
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

  it("asks for a revert with the request proof, and without it if the API refuses the key", async () => {
    const store = await paired();
    const seen: (string | null)[] = [];
    let known = true;
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const proof = header(init);
      seen.push(proof);
      return Promise.resolve(
        proof && !known
          ? Response.json(
              { message: "Re-pair this phone", code: "DEVICE_KEY" },
              { status: 403 },
            )
          : Response.json(ACTION),
      );
    });
    await askRevert(ID, store);
    known = false;
    await askRevert(ID, store);
    await askRevert(ID, memoryStore());
    expect(seen.map((it) => it !== null)).toEqual([true, true, false, false]);
  });

  it("refuses an incomplete held response before hashing it", async () => {
    for (const params of [undefined, null, [], "bad"]) {
      answering({ held: true, params });
      await expect(readParams(ID, await paired())).rejects.toBeInstanceOf(
        ApiError,
      );
    }
  });

  it("reading params sends the request proof", async () => {
    const sent = answering({ held: false });
    expect(await readParams(ID, await paired())).toEqual({ held: false });
    expect(sent[0]!.url).toBe(`/api/actions/${ID}/params`);
    expect(parseDeviceProof(header(sent[0]!.init) ?? "")).not.toBeNull();
  });
});

describe("a new pairing's key is used only once the API takes it", () => {
  const MINUTE = 60_000;
  /** A phone with a working key, then a second pairing whose key is pending. */
  async function repairing() {
    const store = await paired();
    const old = (await deviceKey(store))!.fingerprint;
    const made = await createDeviceKey(store);
    await made.keep();
    return { store, old, fresh: made.fingerprint };
  }

  it("a proof signed with the pending key that the API takes (GET /push/waiting): it replaces the old key", async () => {
    const { store, fresh } = await repairing();
    const sent = replying(200, { waiting: 0, newest: null });
    expect(await confirmPendingKey(store)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("/api/push/waiting");
    expect(parseDeviceProof(header(sent[0]!.init) ?? "")?.key).toBe(fresh);
    expect((await deviceKey(store))?.fingerprint).toBe(fresh);
    expect(await store.getPending()).toBeUndefined();
  });

  it("refused (the pairing failed, or this session is another passkey's): the old key stays; dropped once the pairing can't finish", async () => {
    const { store, old, fresh } = await repairing();
    replying(403, { message: "Re-pair this phone", code: "DEVICE_KEY" });
    expect(await confirmPendingKey(store)).toBe(false);
    expect((await deviceKey(store))?.fingerprint).toBe(old);
    expect((await store.getPending())?.fingerprint).toBe(fresh);
    expect(await confirmPendingKey(store, Date.now() + 16 * MINUTE)).toBe(
      false,
    );
    expect(await store.getPending()).toBeUndefined();
    expect((await deviceKey(store))?.fingerprint).toBe(old);
  });

  it("an answer that says nothing about the key (signed out, 5xx, offline): both stay, for the next try", async () => {
    const { store, old, fresh } = await repairing();
    for (const [status, body] of [
      [401, { message: "Sign in" }],
      [503, { message: "down" }],
    ] as const) {
      replying(status, body);
      expect(await confirmPendingKey(store, Date.now() + 16 * MINUTE)).toBe(
        false,
      );
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("offline"))),
    );
    expect(await confirmPendingKey(store)).toBe(false);
    expect((await deviceKey(store))?.fingerprint).toBe(old);
    expect((await store.getPending())?.fingerprint).toBe(fresh);
  });

  it("nothing pending: no request at all", async () => {
    const sent = replying(200, {});
    expect(await confirmPendingKey(await paired())).toBe(false);
    expect(sent).toEqual([]);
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
  it("binds the device proof to the choice, target and hash before asking for a passkey", async () => {
    const sent = answering({
      id: "challenge-1",
      options: { challenge: "abc" },
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    });
    vi.stubGlobal("navigator", { credentials: {} });
    vi.stubGlobal("PublicKeyCredential", {
      parseRequestOptionsFromJSON: vi.fn(),
      parseCreationOptionsFromJSON: vi.fn(),
    });
    const key = await paired();
    for (const op of [
      "confirm_revision",
      "reject_revision",
      "confirm_gateway",
      "revoke_gateway",
    ] as const) {
      await prepareChange(
        { op, target: ID, content_hash: SHOWN, against: null },
        key,
      );
      const req = sent.at(-1)!;
      expect(req.url).toBe("/api/step-up");
      expect(JSON.parse(req.init.body as string)).toEqual({
        op,
        target: ID,
        content_hash: SHOWN,
      });
      expect(parseDeviceProof(header(req.init) ?? "")).not.toBeNull();
    }
    await prepareChange({ op: "kill_switch_off", target: "kill-switch" }, key);
    expect(JSON.parse(sent.at(-1)!.init.body as string)).toEqual({
      op: "kill_switch_off",
      target: "kill-switch",
    });
  });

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

  it("only the last tap asks for the passkey, whatever answer comes first; a retry is a tap", async () => {
    answering({
      id: "challenge-1",
      options: { challenge: "abc" },
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    });
    const cancelled = new DOMException("no", "NotAllowedError");
    const get = vi.fn(() => Promise.reject(cancelled));
    vi.stubGlobal("navigator", { credentials: { get, create: vi.fn() } });
    vi.stubGlobal(
      "PublicKeyCredential",
      class {
        static parseRequestOptionsFromJSON = (o: unknown) => o;
        static parseCreationOptionsFromJSON = (o: unknown) => o;
      },
    );
    const key = await paired();
    const resume = () =>
      prepareChange({ op: "kill_switch_off", target: "kill-switch" }, key);
    const reject = () =>
      prepareChange(
        {
          op: "reject_revision",
          target: ID,
          content_hash: SHOWN,
          against: null,
        },
        key,
      );
    const [first, second] = await Promise.all([resume(), reject()]);
    await expect(first.run()).rejects.toThrow("You pressed another button.");
    expect(get).not.toHaveBeenCalled();
    await expect(second.run()).rejects.toBe(cancelled);
    expect(get).toHaveBeenCalledTimes(1);

    const third = await resume();
    await expect(second.run()).rejects.toBe(cancelled);
    await expect(third.run()).rejects.toThrow("You pressed another button.");
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe("when more people must approve", () => {
  const approvals = { needed: 3, by: ["Owner"], you: true };
  /** Answers the challenge, then `reply`, with a passkey that says yes. */
  async function change(
    reply: object,
    op: "approve" | "confirm_revision" | "reject_revision",
  ) {
    const challenge = {
      id: "challenge-1",
      options: { challenge: "abc" },
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(challenge))
        .mockResolvedValue(Response.json(reply)),
    );
    class Passkey {
      static parseRequestOptionsFromJSON = (o: unknown) => o;
      static parseCreationOptionsFromJSON = (o: unknown) => o;
      toJSON = () => ({});
    }
    vi.stubGlobal("PublicKeyCredential", Passkey);
    vi.stubGlobal("navigator", {
      credentials: { get: () => Promise.resolve(new Passkey()) },
    });
    const prepared = await prepareChange(
      { op, target: ID, content_hash: SHOWN, against: OTHER },
      await paired(),
    );
    return runPrepared({ current: null }, () => Promise.resolve(prepared));
  }

  it("names the rules that a change of them was compared with", async () => {
    for (const [op, status] of [
      ["confirm_revision", "confirmed"],
      ["reject_revision", "superseded"],
    ] as const) {
      await change({ id: ID, content_hash: SHOWN, status }, op);
      const [, init] = vi.mocked(fetch).mock.calls.at(-1)!;
      expect(JSON.parse(init!.body as string)).toMatchObject({
        content_hash: SHOWN,
        against: OTHER,
      });
    }
  });

  it("says how many are missing, and nothing once it is decided", async () => {
    const waits = { ...ACTION, status: "pending_approval", approvals };
    expect(await change(waits, "approve")).toEqual(approvals);
    expect(
      await change({ ...ACTION, status: "executing" }, "approve"),
    ).toBeUndefined();
    for (const [op, status] of [
      ["confirm_revision", "confirmed"],
      ["reject_revision", "superseded"],
    ] as const) {
      const revision = { id: ID, content_hash: SHOWN };
      expect(
        await change({ ...revision, status: "pending", approvals }, op),
      ).toEqual(approvals);
      expect(await change({ ...revision, status }, op)).toBeUndefined();
      // Never a success that did not happen.
      await expect(
        change({ ...revision, status: "pending" }, op),
      ).rejects.toThrow();
    }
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
