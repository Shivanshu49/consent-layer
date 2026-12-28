import "reflect-metadata";
import {
  DEVICE_HEADER,
  RevisionViewSchema,
  deviceRequestMessage,
  formatDeviceProof,
  parseDeviceProof,
} from "@consent-layer/core";
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { createPublicKey, verify } from "node:crypto";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Browser } from "../test/browser.js";
import { pairPhone, signedInBrowser } from "../test/enrol.js";
import { GATEWAY, type TestApi, startTestApi } from "../test/harness.js";
import type { AuthenticationOptions } from "../test/webauthn.js";
import { CONTROLLERS } from "./app.module.js";
import { ref } from "./ref.js";
import { ROUTE_METADATA, type StepUpSpec } from "./http.js";
import { LOOSENING_OPS, type LooseningOp } from "./step-up.js";

let t: TestApi;
let mark = 0;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.reset();
  const { rows } = await t.sql.query<{ seq: string }>(
    "select coalesce(max(seq), 0) as seq from audit_events",
  );
  mark = Number(rows[0]?.seq ?? 0);
});

const DEVICE_KEY = expect.objectContaining({ code: "DEVICE_KEY" }) as unknown;
const DEVICE_CLOCK = expect.objectContaining({
  code: "DEVICE_CLOCK",
}) as unknown;

/** A new ASK: each its own subject, so no two dedupe into one action. */
const pending = async () =>
  (
    await t.proposeRaw({
      params: { to: "bob@example.com", subject: ulid(), body: "Hi" },
    })
  ).id;
const statusOf = async (id: string) => (await t.get(id)).status;
const events = async (type: string) =>
  (
    await t.sql.query<{ payload: Record<string, unknown> }>(
      "select payload from audit_events where seq > $1 and event_type = $2 order by seq",
      [mark, type],
    )
  ).rows.map((r) => r.payload);
const seen = async () =>
  Number(
    (
      await t.sql.query<{ n: string }>(
        "select count(*) as n from device_requests_seen",
      )
    ).rows[0]?.n,
  );

/** Every route with @StepUp metadata, walked from the controllers, so a new one is covered. */
function stepUpRoutes(): { route: string; op: LooseningOp }[] {
  const found: { route: string; op: LooseningOp }[] = [];
  for (const controller of CONTROLLERS) {
    const prefix = String(Reflect.getMetadata(PATH_METADATA, controller) ?? "");
    const proto = controller.prototype as unknown as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(proto)) {
      const handler = proto[name];
      if (name === "constructor" || typeof handler !== "function") continue;
      const spec = Reflect.getMetadata(ROUTE_METADATA.STEP_UP, handler) as
        StepUpSpec | undefined;
      if (!spec) continue;
      const path = [prefix, String(Reflect.getMetadata(PATH_METADATA, handler))]
        .map((p) => p.replace(/^\/+|\/+$/g, ""))
        .filter(Boolean)
        .join("/");
      const method =
        RequestMethod[
          Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod
        ];
      found.push({ route: `${method} /${path}`, op: spec.op });
    }
  }
  return found;
}

describe("a desktop session cannot approve or loosen on any path", () => {
  it("every @StepUp route and every op: no proof, junk, or a phone's challenge answered by the desktop passkey", async () => {
    const desk = await signedInBrowser(t);
    const phone = await pairPhone(t);
    const action = await pending();
    const revision = RevisionViewSchema.parse(
      (
        await t.call("POST", "/policies/revisions", {
          gateway_id: GATEWAY,
          policies: [
            {
              id: `no-${ulid().toLowerCase()}`,
              effect: "deny",
              action: "gmail.delete",
              when: [],
            },
          ],
          limits: [],
        })
      ).body,
    );
    expect(revision.status).toBe("pending");
    const gateway = ulid();
    await t.sql.query(
      "insert into gateways (id, first_seen_at, last_seen_at) values ($1, now(), now())",
      [gateway],
    );
    const tools = (description: string) => ({
      gateway_id: GATEWAY,
      server: "mail",
      tools: [{ name: "read", description }],
    });
    await t.call("POST", "/tools/definitions", tools("A."));
    const { review } = (await t.call("POST", "/tools/definitions", tools("B.")))
      .body as { review: string };
    const trust = ulid();
    await t.sql.query(
      "insert into trust (id, key, subject, approvals, approved_at, offer_until) values ($1, 'k', '{}', '[]', now(), now() + interval '9 days')",
      [trust],
    );
    await t.sql.query("update settings set kill_switch = true");
    // Each op: the route the controller declares, the concrete request, what step-up names.
    const requests: Record<
      LooseningOp,
      {
        route: string;
        path: string;
        body: object;
        target: string;
        hash?: string;
      }
    > = {
      approve: {
        route: "POST /actions/:id/approve",
        path: `/actions/${action}/approve`,
        body: {},
        target: action,
      },
      kill_switch_off: {
        route: "POST /kill-switch",
        path: "/kill-switch",
        body: { on: false },
        target: "kill-switch",
      },
      confirm_revision: {
        route: "POST /policies/revisions/:id/confirm",
        path: `/policies/revisions/${revision.id}/confirm`,
        body: { content_hash: revision.content_hash },
        target: revision.id,
        hash: revision.content_hash,
      },
      reject_revision: {
        route: "POST /policies/revisions/:id/reject",
        path: `/policies/revisions/${revision.id}/reject`,
        body: {},
        target: revision.id,
      },
      confirm_gateway: {
        route: "POST /gateways/:id/confirm",
        path: `/gateways/${gateway}/confirm`,
        body: {},
        target: gateway,
      },
      revoke_gateway: {
        route: "POST /gateways/:id/revoke",
        path: `/gateways/${GATEWAY}/revoke`,
        body: {},
        target: GATEWAY,
      },
      confirm_tools: {
        route: "POST /tools/reviews/:id/confirm",
        path: `/tools/reviews/${review}/confirm`,
        body: {},
        target: review,
      },
      confirm_trust: {
        route: "POST /trust/:id/confirm",
        path: `/trust/${trust}/confirm`,
        body: { content_hash: "0".repeat(64) },
        target: trust,
        hash: "0".repeat(64),
      },
    };
    const routes = stepUpRoutes();
    expect(new Set(routes.map((r) => r.op))).toEqual(new Set(LOOSENING_OPS));
    for (const { route, op } of routes) {
      // A minute of its own per op: four failed proofs each, under the ten-a-minute budget.
      t.clock.advance(60_000);
      const r = requests[op];
      expect(route, op).toBe(r.route);
      const { session } = (await desk.browser.fetch("GET", "/auth/get-session"))
        .body as { session: { id: string } };
      // The phone's own challenge for exactly this, answered with the desktop's passkey.
      const begun = await phone.request("POST", "/step-up", {
        op,
        target: r.target,
        ...(r.hash ? { content_hash: r.hash } : {}),
      });
      expect(begun.status, op).toBe(200);
      const { id, options } = begun.body as {
        id: string;
        options: AuthenticationOptions;
      };
      for (const step_up of [
        undefined,
        "x",
        { id: ulid(), response: { id: "x" } },
        { id, response: desk.key.assert(options, desk.browser.origin) },
      ]) {
        const reply = await desk.browser.fetch("POST", r.path, {
          ...r.body,
          ...(step_up === undefined ? {} : { step_up }),
        });
        expect(reply.status, `${op} ${JSON.stringify(step_up)}`).toBe(403);
      }
      const asked = await desk.browser.fetch("POST", "/step-up", {
        op,
        target: r.target,
        ...(r.hash ? { content_hash: r.hash } : {}),
      });
      expect(asked.status, op).toBe(403);
      expect(asked.body, op).toEqual(DEVICE_KEY);
      const { rows } = await t.sql.query(
        "select id from auth_step_ups where session_id = $1",
        [session.id],
      );
      expect(rows, op).toEqual([]);
    }
    expect(await statusOf(action)).toBe("pending_approval");
    expect((await t.user("GET", "/kill-switch")).body).toEqual({
      kill_switch: true,
    });
    const after = (await t.user("GET", `/policies/revisions/${revision.id}`))
      .body as { status: string };
    expect(after.status).toBe("pending");
    expect((await t.user("GET", `/tools/reviews/${review}`)).status).toBe(200);
    const { rows: confirmed } = await t.sql.query(
      "select 1 from trust where confirmed_at is not null",
    );
    expect(confirmed).toEqual([]);
    const { rows: gateways } = await t.sql.query<{
      id: string;
      confirmed: boolean;
    }>(
      "select id, confirmed_at is not null as confirmed from gateways order by id",
    );
    expect(
      Object.fromEntries(gateways.map((g) => [g.id, g.confirmed])),
    ).toEqual({ [GATEWAY]: true, [gateway]: false });
  });
});

describe("the phone approves", () => {
  it("with its passkey and its device key's signature; the audit says phone and which device", async () => {
    await signedInBrowser(t);
    await pairPhone(t);
    const phone = await pairPhone(t);
    const id = await pending();
    const begun = await phone.request("POST", "/step-up", {
      op: "approve",
      target: id,
    });
    expect(begun.status).toBe(200);
    const body = begun.body as {
      options: { allowCredentials: { id: string }[] };
      expires_at: string;
    };
    // Only this phone's passkey may answer: not the desktop's, not the other phone's.
    expect(body.options.allowCredentials.map((c) => c.id)).toEqual([
      phone.authenticator.id,
    ]);
    expect(body.expires_at).toBe(
      new Date(t.clock.now() + 120_000).toISOString(),
    );
    const step_up = await phone.stepUp("approve", id);
    const ok = await phone.browser.fetch("POST", `/actions/${id}/approve`, {
      step_up,
    });
    expect(ok.status).toBe(200);
    expect(await statusOf(id)).toBe("executing");
    expect(await events("action.approved")).toEqual([
      expect.objectContaining({
        via: "passkey",
        channel: "phone",
        device: ref(phone.device.fingerprint),
        credential: expect.stringMatching(/^[0-9a-f]{16}$/) as unknown,
      }),
    ]);
  });

  it("names the params it showed: a challenge for other params, or none, approves nothing", async () => {
    const phone = await pairPhone(t);
    const id = await pending();
    const approve = async (step_up: unknown) =>
      phone.browser.fetch("POST", `/actions/${id}/approve`, { step_up });
    // Asked for, signed and answered correctly, but naming params that are not the held ones.
    const wrong = await approve(
      await phone.stepUp("approve", id, "0".repeat(64)),
    );
    expect(wrong.status).toBe(409);
    expect((wrong.body as { message: string }).message).toMatch(
      /not the ones this phone showed/,
    );
    // A challenge that names no params at all.
    const begun = await phone.challenge("approve", id);
    const none = await approve(phone.answer(begun, "approve", id));
    expect(none.status).toBe(403);
    expect(await statusOf(id)).toBe("pending_approval");
    expect(await events("action.approved")).toEqual([]);
    expect((await approve(await phone.stepUp("approve", id))).status).toBe(200);
    expect(await statusOf(id)).toBe("executing");
  });

  it("the service refuses a passkey approval without a hash even if the guard missed it", async () => {
    const id = await pending();
    await expect(
      t.service.approve(id, {
        via: "passkey",
        channel: "phone",
        device: "d",
        credential: "c",
      }),
    ).rejects.toThrow(/Cannot approve/);
    expect(await statusOf(id)).toBe("pending_approval");
    expect(await events("action.approved")).toEqual([]);
  });

  it("the approver key must name the held params too", async () => {
    const id = await pending();
    const path = `/actions/${id}/approve`;
    expect((await t.user("POST", path)).status).toBe(400);
    expect(
      (await t.user("POST", path, { content_hash: "0".repeat(64) })).status,
    ).toBe(409);
    expect(await statusOf(id)).toBe("pending_approval");
    expect(await events("action.approved")).toEqual([]);
    expect((await t.approve(id)).status).toBe(200);
    expect(await statusOf(id)).toBe("executing");
  });

  it("without the device signature: refused with DEVICE_KEY, and that challenge is used up", async () => {
    const phone = await pairPhone(t);
    const id = await pending();
    const step_up = await phone.stepUp("approve", id);
    const { device, ...bare } = step_up;
    const refused = await phone.browser.fetch(
      "POST",
      `/actions/${id}/approve`,
      {
        step_up: bare,
      },
    );
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual(DEVICE_KEY);
    const again = await phone.browser.fetch("POST", `/actions/${id}/approve`, {
      step_up: { ...bare, device },
    });
    expect(again.status).toBe(403);
    expect(await statusOf(id)).toBe("pending_approval");
  });

  it("a device signature over anything else is refused: target, op, challenge, hash, expiry", async () => {
    const phone = await pairPhone(t);
    const id = await pending();
    for (const signed of [
      { target: ulid() },
      { op: "kill_switch_off" },
      { challenge: "bm9uZQ" },
      { content_hash: "0".repeat(64) },
      { expires_at: new Date(t.clock.now() + 60_000).toISOString() },
    ]) {
      const step_up = await phone.stepUp("approve", id, undefined, { signed });
      const reply = await phone.browser.fetch(
        "POST",
        `/actions/${id}/approve`,
        {
          step_up,
        },
      );
      expect(reply.status, JSON.stringify(signed)).toBe(403);
      expect(reply.body, JSON.stringify(signed)).toEqual(DEVICE_KEY);
    }
    expect(await statusOf(id)).toBe("pending_approval");
  });

  it("a valid proof sent after its expiry is refused", async () => {
    const phone = await pairPhone(t);
    const id = await pending();
    const step_up = await phone.stepUp("approve", id);
    t.clock.advance(120_001);
    expect(
      (await phone.browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
        .status,
    ).toBe(403);
    expect(await statusOf(id)).toBe("pending_approval");
  });

  it("another phone's device key with this phone's passkey is refused", async () => {
    const phone = await pairPhone(t);
    const other = await pairPhone(t);
    const id = await pending();
    const step_up = await phone.stepUp("approve", id, undefined, {
      device: other.device,
    });
    const reply = await phone.browser.fetch("POST", `/actions/${id}/approve`, {
      step_up,
    });
    expect(reply.status).toBe(403);
    expect(reply.body).toEqual(DEVICE_KEY);
    expect(await statusOf(id)).toBe("pending_approval");
  });

  it("the phone's passkey synced to a computer: that session has no device key, so it gets nothing", async () => {
    const phone = await pairPhone(t);
    const synced = new Browser(t.base);
    expect((await synced.signIn(phone.authenticator)).status).toBe(200);
    const id = await pending();
    const asked = await synced.fetch("POST", "/step-up", {
      op: "approve",
      target: id,
    });
    expect(asked.status).toBe(403);
    expect(asked.body).toEqual(DEVICE_KEY);
    // The phone's own challenge, answered with the same passkey from the computer.
    const begun = await phone.request("POST", "/step-up", {
      op: "approve",
      target: id,
    });
    const { id: challenge, options } = begun.body as {
      id: string;
      options: AuthenticationOptions;
    };
    const reply = await synced.fetch("POST", `/actions/${id}/approve`, {
      step_up: {
        id: challenge,
        response: phone.authenticator.assert(options, synced.origin),
      },
    });
    expect(reply.status).toBe(403);
    expect(await statusOf(id)).toBe("pending_approval");
  });

  it("the API takes phone proofs for the other loosening operations too", async () => {
    const phone = await pairPhone(t);
    await t.sql.query("update settings set kill_switch = true");
    const off = await phone.stepUp("kill_switch_off", "kill-switch");
    expect(
      (
        await phone.browser.fetch("POST", "/kill-switch", {
          on: false,
          step_up: off,
        })
      ).status,
    ).toBe(200);
    const revision = RevisionViewSchema.parse(
      (
        await t.call("POST", "/policies/revisions", {
          gateway_id: GATEWAY,
          policies: [
            {
              id: `no-${ulid().toLowerCase()}`,
              effect: "deny",
              action: "gmail.delete",
              when: [],
            },
          ],
          limits: [],
        })
      ).body,
    );
    const confirm = await phone.stepUp(
      "confirm_revision",
      revision.id,
      revision.content_hash,
    );
    expect(
      (
        await phone.browser.fetch(
          "POST",
          `/policies/revisions/${revision.id}/confirm`,
          { content_hash: revision.content_hash, step_up: confirm },
        )
      ).status,
    ).toBe(200);
  });
});

/** The same proof with its signature rewritten to (r, n − s): another valid signature. */
function malleated(header: string): string {
  const proof = parseDeviceProof(header)!;
  const n = BigInt(
    "0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551",
  );
  const raw = Buffer.from(proof.signature, "base64url");
  const s = BigInt(`0x${raw.subarray(32).toString("hex")}`);
  const flipped = Buffer.from((n - s).toString(16).padStart(64, "0"), "hex");
  return formatDeviceProof({
    ...proof,
    signature: Buffer.concat([raw.subarray(0, 32), flipped]).toString(
      "base64url",
    ),
  });
}

describe("deny: any session may, and a proof it carries must verify", () => {
  it("a desktop session denies with the session alone; the phone's deny names the phone", async () => {
    const desk = await signedInBrowser(t);
    const phone = await pairPhone(t);
    const [a, b] = [await pending(), await pending()];
    expect(
      (await desk.browser.fetch("POST", `/actions/${a}/deny`)).status,
    ).toBe(200);
    expect((await phone.request("POST", `/actions/${b}/deny`)).status).toBe(
      200,
    );
    expect(await statusOf(a)).toBe("denied");
    expect(await statusOf(b)).toBe("denied");
    const denied = await events("action.denied");
    expect(denied).toEqual([
      expect.objectContaining({ via: "session" }),
      expect.objectContaining({
        via: "device",
        device: ref(phone.device.fingerprint),
      }),
    ]);
    expect(denied[0]).not.toHaveProperty("device");
  });

  it("a proof that does not verify is refused, never taken as a session deny", async () => {
    const desk = await signedInBrowser(t);
    const id = await pending();
    const reply = await desk.browser.fetch(
      "POST",
      `/actions/${id}/deny`,
      {},
      { headers: { [DEVICE_HEADER]: `${"a".repeat(64)}.1.${"A".repeat(86)}` } },
    );
    expect(reply.status).toBe(403);
    expect(reply.body).toEqual(DEVICE_KEY);
    expect(await statusOf(id)).toBe("pending_approval");
  });

  it("a proof is accepted once: the same header again, or with its signature rewritten, is DEVICE_KEY", async () => {
    const phone = await pairPhone(t);
    const [a, b] = [await pending(), await pending()];
    const path = `/actions/${a}/deny`;
    const header = phone.device.proofHeader("POST", path);
    expect((await phone.request("POST", path, {}, header)).status).toBe(200);
    const twice = await phone.request("POST", path, {}, header);
    expect(twice.status).toBe(403);
    expect(twice.body).toEqual(DEVICE_KEY);
    // A second valid signature over the same message: still the same request.
    const other = phone.device.proofHeader("POST", `/actions/${b}/deny`);
    expect(
      (await phone.request("POST", `/actions/${b}/deny`, {}, other)).status,
    ).toBe(200);
    const rewritten = malleated(other);
    const proof = parseDeviceProof(rewritten)!;
    expect(proof.signature).not.toBe(parseDeviceProof(other)?.signature);
    expect(
      verify(
        "sha256",
        Buffer.from(
          deviceRequestMessage({
            method: "POST",
            path: `/actions/${b}/deny`,
            body: {},
            at: proof.at,
          }),
        ),
        {
          key: createPublicKey({
            key: Buffer.from(phone.device.publicKey, "base64url"),
            format: "der",
            type: "spki",
          }),
          dsaEncoding: "ieee-p1363",
        },
        Buffer.from(proof.signature, "base64url"),
      ),
    ).toBe(true);
    const replayed = await phone.request(
      "POST",
      `/actions/${b}/deny`,
      {},
      rewritten,
    );
    expect(replayed.status).toBe(403);
    expect(replayed.body).toEqual(DEVICE_KEY);
  });

  it("a second API on the same database (a restart, another process) refuses a header the first accepted", async () => {
    const phone = await pairPhone(t);
    const [a, b] = [await pending(), await pending()];
    const header = phone.device.proofHeader("POST", `/actions/${a}/deny`);
    expect(
      (await phone.request("POST", `/actions/${a}/deny`, {}, header)).status,
    ).toBe(200);
    const second = await startTestApi({
      env: {
        sessionSecret: t.env.sessionSecret,
        approverPublicKey: t.env.approverPublicKey,
      },
    });
    try {
      second.clock.advance(t.clock.now() - second.clock.now());
      const again = new Browser(second.base);
      for (const [k, v] of phone.browser.cookies) again.cookies.set(k, v);
      const replayed = await again.fetch(
        "POST",
        `/actions/${a}/deny`,
        {},
        { headers: { [DEVICE_HEADER]: header } },
      );
      expect(replayed.status).toBe(403);
      expect(replayed.body).toEqual(DEVICE_KEY);
      // The session and the key are good there: a fresh proof works.
      const fresh = await again.fetch(
        "POST",
        `/actions/${b}/deny`,
        {},
        {
          headers: {
            [DEVICE_HEADER]: phone.device.proofHeader(
              "POST",
              `/actions/${b}/deny`,
              {},
              second.clock.now(),
            ),
          },
        },
      );
      expect(fresh.status).toBe(200);
    } finally {
      await second.close();
    }
  });

  it("a wrong signature writes nothing; the sweep drops expired proofs and keeps current ones", async () => {
    const phone = await pairPhone(t);
    const id = await pending();
    const path = `/actions/${id}/deny`;
    const before = await seen();
    const good = parseDeviceProof(phone.device.proofHeader("POST", path))!;
    const wrong = formatDeviceProof({
      ...good,
      signature: phone.device.sign("something else"),
    });
    expect((await phone.request("POST", path, {}, wrong)).status).toBe(403);
    expect(await seen()).toBe(before);
    // One proof now, one 121 s later: past the first one's window, the sweep drops only it.
    expect((await phone.request("GET", `/actions/${id}/params`)).status).toBe(
      200,
    );
    t.clock.advance(121_000);
    expect((await phone.request("GET", `/actions/${id}/params`)).status).toBe(
      200,
    );
    await t.sweep();
    const { rows } = await t.sql.query<{ expires_at: Date }>(
      "select expires_at from device_requests_seen",
    );
    expect(rows.map((r) => r.expires_at.getTime())).toEqual([
      t.clock.now() + 120_000,
    ]);
  });

  it("a proof for another action, another body or another method is refused", async () => {
    const phone = await pairPhone(t);
    const [a, b] = [await pending(), await pending()];
    const path = `/actions/${a}/deny`;
    for (const header of [
      phone.device.proofHeader("POST", `/actions/${b}/deny`),
      phone.device.proofHeader("POST", path, { reason: "x" }),
      phone.device.proofHeader("GET", path),
    ]) {
      const reply = await phone.request("POST", path, {}, header);
      expect(reply.status).toBe(403);
      expect(reply.body).toEqual(DEVICE_KEY);
    }
    expect(await statusOf(a)).toBe("pending_approval");
    expect(await statusOf(b)).toBe("pending_approval");
  });

  it("a body the signed message cannot hold (a lone surrogate) is refused, not a server error", async () => {
    const phone = await pairPhone(t);
    const id = await pending();
    const path = `/actions/${id}/deny`;
    const header = phone.device.proofHeader("POST", path);
    const res = await fetch(`${t.base}${path}`, {
      method: "POST",
      headers: {
        origin: phone.browser.origin,
        "sec-fetch-site": "same-origin",
        "x-consent-csrf": "1",
        "content-type": "application/json",
        cookie: [...phone.browser.cookies]
          .map(([k, v]) => `${k}=${v}`)
          .join("; "),
        [DEVICE_HEADER]: header,
      },
      body: '{"x":"\\ud800"}',
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(DEVICE_KEY);
    expect(await statusOf(id)).toBe("pending_approval");
  });

  it("the approver key's Bearer token denies with no header", async () => {
    const id = await pending();
    expect((await t.user("POST", `/actions/${id}/deny`)).status).toBe(200);
  });
});

describe("GET /actions/:id/params from a session", () => {
  it("needs a fresh device proof for exactly that request, once, within two minutes of the API's clock", async () => {
    const phone = await pairPhone(t);
    const [id, other] = [await pending(), await pending()];
    const path = `/actions/${id}/params`;
    const bare = await phone.browser.fetch("GET", path);
    expect(bare.status).toBe(403);
    expect(bare.body).toEqual(DEVICE_KEY);
    const header = phone.device.proofHeader("GET", path);
    const read = await phone.request("GET", path, undefined, header);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({
      held: true,
      params: { to: "bob@example.com", body: "Hi" },
    });
    expect((await phone.request("GET", path, undefined, header)).body).toEqual(
      DEVICE_KEY,
    );
    for (const wrong of [
      phone.device.proofHeader("GET", `/actions/${other}/params`),
      phone.device.proofHeader("POST", path),
    ])
      expect((await phone.request("GET", path, undefined, wrong)).body).toEqual(
        DEVICE_KEY,
      );
    for (const skew of [-121_000, 121_000]) {
      const reply = await phone.request(
        "GET",
        path,
        undefined,
        phone.device.proofHeader("GET", path, undefined, t.clock.now() + skew),
      );
      expect(reply.status, String(skew)).toBe(403);
      expect(reply.body, String(skew)).toEqual(DEVICE_CLOCK);
    }
    expect((await t.user("GET", path)).status).toBe(200);
  });

  it("refuses the phone's key once its passkey is removed, even in a new session", async () => {
    const desk = await signedInBrowser(t);
    const phone = await pairPhone(t);
    const id = await pending();
    expect(
      (await t.user("POST", `/passkeys/${phone.passkeyId}/revoke`)).status,
    ).toBe(200);
    // Removing ends every session: the phone signs in again with a passkey synced from the desktop.
    expect((await phone.browser.signIn(desk.key)).status).toBe(200);
    const reply = await phone.request("GET", `/actions/${id}/params`);
    expect(reply.status).toBe(403);
    expect(reply.body).toEqual(DEVICE_KEY);
  });
});
