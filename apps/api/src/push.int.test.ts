import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { pairPhone, signedInBrowser } from "../test/enrol.js";
import {
  BODY,
  DELAY_SENDS,
  GATEWAY,
  READ_CALL,
  type TestApi,
  proposal,
  startTestApi,
} from "../test/harness.js";
import { createApi } from "./app.module.js";
import { ref } from "./enrollments.js";
import { type PushTransport, type Waiting, fetchTransport } from "./push.js";
import { vapidPublicKey } from "./web-push.js";

const FCM = "https://fcm.googleapis.com/fcm/send/endpoint-secret-123";
const PUSH_SERVICE =
  "This browser's push service isn't supported. Use Chrome or Firefox on Android, or Safari on iPhone from the Home Screen (docs/phone.md).";

let t: TestApi;
const sent: { url: string; init: RequestInit }[] = [];
let answer: PushTransport = () => Promise.resolve({ status: 201 });

beforeAll(async () => {
  t = await startTestApi({
    pushTransport: (url, init) => {
      sent.push({ url, init });
      return answer(url, init);
    },
  });
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.reset();
  sent.length = 0;
  answer = () => Promise.resolve({ status: 201 });
});
afterEach(() => vi.restoreAllMocks());

type Phone = Awaited<ReturnType<typeof pairPhone>>;
const subscribe = (phone: Phone, endpoint = FCM) =>
  phone.request("POST", "/push/subscriptions", { endpoint });
const subscriptions = async () =>
  (
    await t.sql.query<{ endpoint: string }>(
      "select endpoint from push_subscriptions order by created_at",
    )
  ).rows.map((r) => r.endpoint);
/** A phone with one subscription. */
async function subscribed(): Promise<Phone> {
  const phone = await pairPhone(t);
  expect((await subscribe(phone)).status).toBe(200);
  return phone;
}
/** Every proposal its own params, so none is a duplicate of a held one. */
let n = 0;
const fresh = () => ({ to: `p${++n}@example.com`, subject: "Hi", body: BODY });
/** Long enough for a push the code should not send to have been recorded. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
const claimsOf = (authorization: string) =>
  Buffer.from(
    /^vapid t=[^.]+\.([^.]+)\./.exec(authorization)?.[1] ?? "",
    "base64url",
  ).toString();

describe("sending", () => {
  it("a new ASK sends one empty push to the phone: POST, no body, TTL, Urgency, vapid, nothing about the action", async () => {
    await subscribed();
    const params = { to: "carol@example.com", subject: "Payroll", body: BODY };
    const ask = await t.proposeRaw({ agent: "push-agent-x", params });
    expect(ask).toMatchObject({ decision: "ASK", status: "pending_approval" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const { url, init } = sent[0]!;
    expect(url).toBe(FCM);
    expect(init.method).toBe("POST");
    expect(init.body ?? null).toBeNull();
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    expect(headers.get("ttl")).toBe("3600");
    expect(headers.get("urgency")).toBe("high");
    expect(headers.has("content-encoding")).toBe(false);
    const authorization = headers.get("authorization") ?? "";
    expect(authorization).toMatch(
      /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/,
    );
    const everything = JSON.stringify([
      url,
      [...headers],
      claimsOf(authorization),
    ]);
    for (const secret of [
      ask.id,
      "push-agent-x",
      "gmail.send",
      "carol@example.com",
      "Payroll",
      BODY,
    ])
      expect(everything).not.toContain(secret);
  });

  it("an identical retry, a duplicate, an ALLOW, a DENY and a DELAY send nothing", async () => {
    await t.rules({
      policies: [
        {
          ...DELAY_SENDS,
          when: [{ param: "subject", op: "equals", value: "delay" }],
        },
        {
          id: "no-send",
          effect: "deny",
          action: "gmail.send",
          when: [{ param: "subject", op: "equals", value: "deny" }],
        },
      ],
      limits: [],
    });
    await subscribed();
    const req = proposal({ params: fresh() });
    expect((await t.call("POST", "/actions", req)).status).toBe(200);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    sent.length = 0;
    // Past the 15 s window: from here a push could go, so nothing sent means none was asked for.
    t.clock.advance(15_000);

    expect((await t.call("POST", "/actions", req)).status).toBe(200);
    const again = await t.proposeRaw({ params: req.params });
    expect(again.duplicate).toBe(true);
    expect((await t.proposeRaw(READ_CALL)).decision).toBe("ALLOW");
    const withSubject = (subject: string) =>
      t.proposeRaw({ params: { ...fresh(), subject } });
    expect((await withSubject("deny")).decision).toBe("DENY");
    expect((await withSubject("delay")).decision).toBe("DELAY");
    await settle();
    expect(sent).toEqual([]);

    // A new ASK still sends: the ones above were skipped, not the sender broken.
    await t.proposeRaw({ params: fresh() });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
  });

  it("a burst of asks sends one push per phone, then one more at 15 s without a new ask", async () => {
    await subscribed();
    const other = await pairPhone(t);
    expect((await subscribe(other, `${FCM}-other`)).status).toBe(200);
    // At once: the claim is atomic, so two notifies can never both send.
    await Promise.all(
      Array.from({ length: 5 }, () => t.proposeRaw({ params: fresh() })),
    );
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    await settle();
    expect(sent.map((s) => s.url).sort()).toEqual([FCM, `${FCM}-other`]);

    t.clock.advance(14_999);
    await t.proposeRaw({ params: fresh() });
    await t.sweep();
    expect(sent).toHaveLength(2);

    t.clock.advance(1);
    await Promise.all([t.sweep(), t.sweep()]);
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    expect(
      sent
        .slice(2)
        .map((s) => s.url)
        .sort(),
    ).toEqual([FCM, `${FCM}-other`]);
    t.clock.advance(15_000);
    await t.sweep();
    expect(sent).toHaveLength(4);
    // The phone reads the real count when the push arrives.
    const waiting = await other.request("GET", "/push/waiting");
    expect((waiting.body as Waiting).waiting).toBe(6);
  });

  it.each([
    "approve",
    "deny",
    "expire",
    "late approval",
    "late denial",
    "cancel",
    "withdraw",
    "kill switch",
    "file switch",
    "gateway revoked",
  ])(
    "%s removes a waiting action and sends one empty push",
    async (decision) => {
      const phone = await subscribed();
      const { id } = await t.proposeRaw({ params: fresh() });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      t.clock.advance(15_000);
      const approveElsewhere = async () => {
        const other = await pairPhone(t);
        return other.browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: await other.stepUp("approve", id),
        });
      };
      switch (decision) {
        case "approve":
          expect((await approveElsewhere()).status).toBe(200);
          break;
        case "deny":
          await t.service.deny(id);
          break;
        case "expire":
          t.clock.advance(t.env.askExpiryMs);
          await t.sweep();
          break;
        case "late approval":
        case "late denial":
          t.clock.advance(t.env.askExpiryMs);
          expect(
            (decision === "late approval"
              ? await approveElsewhere()
              : await t.user("POST", `/actions/${id}/deny`)
            ).status,
          ).toBe(409);
          break;
        case "cancel":
          await t.service.cancel(id);
          break;
        case "withdraw":
          await t.service.withdraw(id);
          break;
        case "kill switch":
          await t.killSwitch(true);
          break;
        case "file switch":
          await t.service.cancelHeld();
          break;
        case "gateway revoked":
          expect((await phone.changeGateway(GATEWAY, "revoke")).status).toBe(
            200,
          );
          break;
      }
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]!.init.body).toBeUndefined();
      expect((await phone.request("GET", "/push/waiting")).body).toEqual({
        waiting: 0,
        newest: null,
      });
    },
  );

  it.each(["approve", "deny"])(
    "a phone's %s updates the other phone only",
    async (decision) => {
      const phone = await subscribed();
      const other = await pairPhone(t);
      expect((await subscribe(other, `${FCM}-other`)).status).toBe(200);
      const { id } = await t.proposeRaw({ params: fresh() });
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      t.clock.advance(15_000);
      const reply =
        decision === "approve"
          ? await phone.browser.fetch("POST", `/actions/${id}/approve`, {
              step_up: await phone.stepUp("approve", id),
            })
          : await phone.request("POST", `/actions/${id}/deny`);
      expect(reply.status).toBe(200);
      await vi.waitFor(() =>
        expect(sent.slice(2).map((s) => s.url)).toEqual([`${FCM}-other`]),
      );
    },
  );

  it("a refused approval, staged-only changes and an empty kill switch send nothing", async () => {
    await t.rules({ policies: [DELAY_SENDS], limits: [] });
    const phone = await subscribed();
    const { id } = await t.proposeRaw({
      params: fresh(),
      hold_for_review: "Check this send",
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    t.clock.advance(15_000);
    expect(
      (
        await phone.browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: await phone.stepUp("approve", id, "0".repeat(64)),
        })
      ).status,
    ).toBe(409);
    const staged = await t.proposeRaw({ params: fresh() });
    expect(staged.status).toBe("staged");
    await t.service.cancel(staged.id);
    await settle();
    expect(sent).toHaveLength(1);
    await t.killSwitch(true);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    t.clock.advance(15_000);
    await t.killSwitch(true);
    await settle();
    expect(sent).toHaveLength(2);
  });

  it("a restarted API recovers a pending decision only once it can answer the phone", async () => {
    await subscribed();
    const { id } = await t.proposeRaw({ params: fresh() });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await t.service.deny(id);
    await settle();
    expect(sent).toHaveLength(1);
    t.clock.advance(15_000);
    const next = await createApi(t.env, {
      timers: t.timers,
      now: t.clock.now,
      logLevels: ["error", "warn"],
      pushTransport: (url, init) => {
        sent.push({ url, init });
        return Promise.resolve({ status: 201 });
      },
    });
    try {
      expect(sent).toHaveLength(1);
      await next.app.listen(0, "127.0.0.1");
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]!.url).toBe(FCM);
      await t.sweep();
      expect(sent).toHaveLength(2);
    } finally {
      await next.close();
    }
  });

  it("only to active phone passkeys' subscriptions", async () => {
    await subscribed();
    await t.sql.query("update auth_passkey set activated_at = null");
    await t.proposeRaw({ params: fresh() });
    await settle();
    expect(sent).toEqual([]);
  });
});

describe("what is waiting", () => {
  it("gives the phone the count and newest id with fixed text for older workers", async () => {
    const phone = await pairPhone(t);
    const waiting = async () => {
      const reply = await phone.request("GET", "/push/waiting");
      expect(reply.status).toBe(200);
      return reply.body as Waiting;
    };
    expect(await waiting()).toEqual({ waiting: 0, newest: null });
    const first = await t.proposeRaw({ params: fresh() });
    expect(await waiting()).toEqual({
      waiting: 1,
      newest: { id: first.id, agent: "Consent Layer" },
    });

    t.clock.advance(1_000);
    const second = await t.proposeRaw({
      agent: "/private/mail.send",
      params: fresh(),
    });
    expect(await waiting()).toEqual({
      waiting: 2,
      newest: { id: second.id, agent: "Consent Layer" },
    });

    const noProof = await phone.browser.fetch("GET", "/push/waiting");
    expect(noProof.status).toBe(403);
    expect(noProof.body).toMatchObject({ code: "DEVICE_KEY" });
    const { browser } = await signedInBrowser(t);
    const desktop = await browser.fetch("GET", "/push/waiting");
    expect(desktop.status).toBe(403);
    expect(desktop.body).toMatchObject({ code: "DEVICE_KEY" });
  });
});

describe("failures", () => {
  it("a 404 or 410 deletes the subscription", async () => {
    for (const status of [410, 404]) {
      await t.reset();
      await subscribed();
      answer = () => Promise.resolve({ status });
      await t.proposeRaw({ params: fresh() });
      await vi.waitFor(async () => expect(await subscriptions()).toEqual([]));
    }
  });

  it("the default transport never follows a redirect", async () => {
    const hits: string[] = [];
    const target = createServer((req, res) => {
      hits.push(req.url ?? "");
      res.end();
    });
    await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
    const to = `http://127.0.0.1:${(target.address() as AddressInfo).port}/inside`;
    const redirect = createServer((_req, res) => {
      res.writeHead(301, { location: to });
      res.end();
    });
    await new Promise<void>((r) => redirect.listen(0, "127.0.0.1", r));
    const from = `http://127.0.0.1:${(redirect.address() as AddressInfo).port}/push`;
    try {
      await expect(fetchTransport(from, { method: "POST" })).rejects.toThrow();
      expect(hits).toEqual([]);
    } finally {
      target.close();
      redirect.close();
    }
  });

  it("a push service that never answers delays nothing and is cut off at 10 s", async () => {
    await subscribed();
    let aborted: unknown;
    answer = (_url, init) =>
      new Promise(() => {
        init.signal?.addEventListener("abort", () => {
          aborted = init.signal?.reason;
        });
      });
    const started = performance.now();
    const ask = await t.proposeRaw({ params: fresh() });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(ask.decision).toBe("ASK");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.init.signal).toBeInstanceOf(AbortSignal);
    await vi.waitFor(
      () => expect((aborted as Error | undefined)?.name).toBe("TimeoutError"),
      { timeout: 12_000, interval: 200 },
    );
  }, 20_000);

  it("a transport that throws leaves the decision and its audit event as they were", async () => {
    await subscribed();
    answer = () => Promise.reject(new Error("boom"));
    const ask = await t.proposeRaw({ params: fresh() });
    expect(ask).toMatchObject({ decision: "ASK", status: "pending_approval" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await settle();
    expect((await t.get(ask.id)).status).toBe("pending_approval");
    const events = await t.sql.query<{ event_type: string }>(
      "select event_type from audit_events where action_id = $1",
      [ask.id],
    );
    expect(events.rows.map((r) => r.event_type)).toEqual(["action.proposed"]);
  });
});

describe("subscribing", () => {
  it("the public key, for the phone's browser", async () => {
    const { browser } = await signedInBrowser(t);
    const reply = await browser.fetch("GET", "/push/key");
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      key: vapidPublicKey(t.env.vapidKey).toString("base64url"),
    });
  });

  it("only a paired phone, only an allowed push service, only {endpoint}", async () => {
    const { browser } = await signedInBrowser(t);
    const desktop = await browser.fetch("POST", "/push/subscriptions", {
      endpoint: FCM,
    });
    expect(desktop.status).toBe(403);
    expect(desktop.body).toMatchObject({ code: "DEVICE_KEY" });
    const token = await t.user("POST", "/push/subscriptions", {
      endpoint: FCM,
    });
    expect(token.status).toBe(400);

    const phone = await pairPhone(t);
    for (const endpoint of [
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
    ]) {
      const reply = await subscribe(phone, endpoint);
      expect(reply.status, endpoint).toBe(400);
      expect(reply.body, endpoint).toMatchObject({
        code: "PUSH_SERVICE",
        message: PUSH_SERVICE,
      });
    }
    for (const body of [
      { endpoint: FCM, keys: { p256dh: "x", auth: "y" } },
      { endpoint: `https://fcm.googleapis.com/${"x".repeat(2_048)}` },
      {},
    ])
      expect(
        (await phone.request("POST", "/push/subscriptions", body)).status,
      ).toBe(400);
    expect(await subscriptions()).toEqual([]);
  });

  it("at most five per phone: a sixth drops the oldest; the same endpoint again is one", async () => {
    const phone = await pairPhone(t);
    const endpoints = [1, 2, 3, 4, 5, 6].map((i) => `${FCM}-${i}`);
    for (const endpoint of endpoints)
      expect((await subscribe(phone, endpoint)).status).toBe(200);
    expect(await subscriptions()).toEqual(endpoints.slice(1));
    expect((await subscribe(phone, endpoints[5])).status).toBe(200);
    expect(await subscriptions()).toHaveLength(5);
  });

  it("consent:passkeys remove deletes that phone's subscriptions", async () => {
    const phone = await subscribed();
    const other = await pairPhone(t);
    expect((await subscribe(other, `${FCM}-other`)).status).toBe(200);
    expect(
      (await t.user("POST", `/passkeys/${phone.passkeyId}/revoke`)).status,
    ).toBe(200);
    expect(await subscriptions()).toEqual([`${FCM}-other`]);
  });

  it("the API's log never holds an endpoint", async () => {
    const lines: string[] = [];
    for (const stream of [process.stdout, process.stderr])
      vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => {
        lines.push(String(chunk));
        return true;
      });
    const phone = await subscribed();
    answer = () => Promise.resolve({ status: 500 });
    await t.proposeRaw({ params: fresh() });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    t.clock.advance(15_000);
    answer = () => Promise.reject(new TypeError("fetch failed"));
    await t.proposeRaw({ params: fresh() });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    await subscribe(phone, "https://evil.com/endpoint-secret-123");
    await settle();
    vi.restoreAllMocks();
    const log = lines.join("");
    expect(log).toContain("push failed: 500");
    expect(log).toContain("push failed: TypeError");
    expect(log).not.toContain("endpoint-secret-123");
  });
});

describe("is this browser's subscription kept", () => {
  /** What the phone's page asks: its own endpoint, as a sha256 (an endpoint is never in a URL). */
  const mine = (phone: Phone, endpoint = FCM) =>
    phone.request(
      "GET",
      `/push/subscriptions/mine?endpoint_sha256=${createHash("sha256").update(endpoint).digest("hex")}`,
    );
  const subscribedOf = async (phone: Phone, endpoint = FCM) => {
    const reply = await mine(phone, endpoint);
    expect(reply.status).toBe(200);
    expect(Object.keys(reply.body as object)).toEqual(["subscribed"]);
    return (reply.body as { subscribed: boolean }).subscribed;
  };

  it("yes once kept, for that phone only; no after the push service says gone (410)", async () => {
    const phone = await pairPhone(t);
    expect(await subscribedOf(phone)).toBe(false);
    expect((await subscribe(phone)).status).toBe(200);
    expect(await subscribedOf(phone)).toBe(true);
    expect(await subscribedOf(phone, `${FCM}-other`)).toBe(false);
    // Another phone asking about the same endpoint: not its subscription.
    expect(await subscribedOf(await pairPhone(t))).toBe(false);

    answer = () => Promise.resolve({ status: 410 });
    await t.proposeRaw({ params: fresh() });
    await vi.waitFor(async () => expect(await subscriptions()).toEqual([]));
    expect(await subscribedOf(phone)).toBe(false);
  });

  it("no once five newer ones dropped it (the five-limit)", async () => {
    const phone = await pairPhone(t);
    expect((await subscribe(phone)).status).toBe(200);
    for (const i of [1, 2, 3, 4])
      expect((await subscribe(phone, `${FCM}-${i}`)).status).toBe(200);
    expect(await subscribedOf(phone)).toBe(true);
    expect((await subscribe(phone, `${FCM}-5`)).status).toBe(200);
    expect(await subscribedOf(phone)).toBe(false);
    expect(await subscribedOf(phone, `${FCM}-5`)).toBe(true);
  });

  it("no after the phone turned it off, once in the audit log, and never for another phone", async () => {
    const phone = await pairPhone(t);
    const other = await pairPhone(t);
    await subscribe(phone);
    const off = (from: Phone, endpoint = FCM) =>
      from.request("POST", "/push/subscriptions/remove", { endpoint });
    expect((await off(other)).status).toBe(200);
    expect((await off(phone, `${FCM}-other`)).status).toBe(200);
    expect(await subscribedOf(phone)).toBe(true);
    expect((await off(phone)).status).toBe(200);
    expect((await off(phone)).status).toBe(200);
    expect(await subscribedOf(phone)).toBe(false);
    const { rows } = await t.sql.query<{ payload: Record<string, unknown> }>(
      "select payload from audit_events where event_type = 'push.unsubscribed' order by seq desc limit 1",
    );
    expect(rows[0]?.payload).toMatchObject({ reason: "user", via: "device" });
    await t.proposeRaw({ params: fresh() });
    await settle();
    expect(sent).toEqual([]);
    const { browser } = await signedInBrowser(t);
    expect(
      (
        await browser.fetch("POST", "/push/subscriptions/remove", {
          endpoint: FCM,
        })
      ).status,
    ).toBe(403);
  });

  it("only a paired phone, only a sha256", async () => {
    const phone = await pairPhone(t);
    const { browser } = await signedInBrowser(t);
    const hash = createHash("sha256").update(FCM).digest("hex");
    const desktop = await browser.fetch(
      "GET",
      `/push/subscriptions/mine?endpoint_sha256=${hash}`,
    );
    expect(desktop.status).toBe(403);
    expect(desktop.body).toMatchObject({ code: "DEVICE_KEY" });
    expect(
      (await t.user("GET", `/push/subscriptions/mine?endpoint_sha256=${hash}`))
        .status,
    ).toBe(400);
    for (const query of [
      "",
      `?endpoint_sha256=${hash.toUpperCase()}`,
      `?endpoint_sha256=${hash.slice(1)}`,
      `?endpoint=${encodeURIComponent(FCM)}`,
      `?endpoint_sha256=${hash}&endpoint=${encodeURIComponent(FCM)}`,
    ])
      expect(
        (await phone.request("GET", `/push/subscriptions/mine${query}`)).status,
        query,
      ).toBe(400);
  });
});

describe("the audit log", () => {
  /** Every push event, oldest first. */
  const pushEvents = async () =>
    (
      await t.sql.query<{
        event_type: string;
        actor: string;
        payload: Record<string, unknown>;
      }>(
        "select event_type, actor, payload from audit_events where event_type like 'push.%' order by seq",
      )
    ).rows;
  /** The passkey reference the auth.passkey.* events carry. */
  const credentialOf = async (passkeyId: string) =>
    ref(
      (
        await t.sql.query<{ credential_id: string }>(
          "select credential_id from auth_passkey where id = $1",
          [passkeyId],
        )
      ).rows[0]!.credential_id,
    );
  const byPhone = (phone: Phone) => ({
    via: "device",
    device: ref(phone.device.fingerprint),
  });

  it("push.subscribed and push.unsubscribed name the passkey, never the endpoint: limit and moved", async () => {
    const phone = await pairPhone(t);
    const cred = await credentialOf(phone.passkeyId);
    const endpoints = [1, 2, 3, 4, 5, 6].map((i) => `${FCM}-${i}`);
    for (const endpoint of endpoints)
      expect((await subscribe(phone, endpoint)).status).toBe(200);
    const other = await pairPhone(t);
    const otherCred = await credentialOf(other.passkeyId);
    expect((await subscribe(other, endpoints[5])).status).toBe(200);

    const subscribed = {
      event_type: "push.subscribed",
      actor: "user",
      payload: { credential: cred, ...byPhone(phone) },
    };
    // The log is append-only: earlier tests' events are there too.
    const mine = (await pushEvents()).filter((e) =>
      [cred, otherCred].includes(e.payload.credential as string),
    );
    expect(mine).toEqual([
      ...Array.from({ length: 6 }, () => subscribed),
      {
        event_type: "push.unsubscribed",
        actor: "user",
        payload: { credential: cred, reason: "limit", ...byPhone(phone) },
      },
      {
        event_type: "push.subscribed",
        actor: "user",
        payload: { credential: otherCred, ...byPhone(other) },
      },
      {
        event_type: "push.unsubscribed",
        actor: "user",
        payload: { credential: cred, reason: "moved", ...byPhone(other) },
      },
    ]);
    expect(JSON.stringify(await pushEvents())).not.toMatch(
      /googleapis|endpoint/,
    );
  });

  it("a 404 or 410 is push.unsubscribed by the system (gone); removing the passkey, one per subscription (passkey_revoked)", async () => {
    const phone = await subscribed();
    const cred = await credentialOf(phone.passkeyId);
    answer = () => Promise.resolve({ status: 410 });
    await t.proposeRaw({ params: fresh() });
    await vi.waitFor(async () => expect(await subscriptions()).toEqual([]));
    await vi.waitFor(async () =>
      expect((await pushEvents()).at(-1)).toEqual({
        event_type: "push.unsubscribed",
        actor: "system",
        payload: { credential: cred, reason: "gone" },
      }),
    );

    for (const endpoint of [`${FCM}-a`, `${FCM}-b`])
      expect((await subscribe(phone, endpoint)).status).toBe(200);
    expect(
      (await t.user("POST", `/passkeys/${phone.passkeyId}/revoke`)).status,
    ).toBe(200);
    const revoked = {
      event_type: "push.unsubscribed",
      actor: "user",
      payload: { credential: cred, reason: "passkey_revoked", via: "token" },
    };
    expect((await pushEvents()).slice(-2)).toEqual([revoked, revoked]);
    expect(await subscriptions()).toEqual([]);
    expect(JSON.stringify(await pushEvents())).not.toMatch(
      /googleapis|endpoint/,
    );
  });

  it("consent:enroll --reset: one push.unsubscribed per subscription it removes (reset), naming the passkey, never the endpoint", async () => {
    const phone = await subscribed();
    const cred = await credentialOf(phone.passkeyId);
    expect((await subscribe(phone, `${FCM}-b`)).status).toBe(200);
    expect((await t.user("POST", "/enrollments/reset")).status).toBe(200);
    const reset = {
      event_type: "push.unsubscribed",
      actor: "user",
      payload: { credential: cred, reason: "reset", via: "token" },
    };
    expect((await pushEvents()).slice(-2)).toEqual([reset, reset]);
    expect(await subscriptions()).toEqual([]);
    expect(JSON.stringify(await pushEvents())).not.toMatch(
      /googleapis|endpoint/,
    );
  });
});
