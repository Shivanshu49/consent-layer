import { RevisionViewSchema, gatewayHash } from "@consent-layer/core";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Challenge, pairPhone, signedInBrowser } from "../test/enrol.js";
import { GATEWAY, type TestApi, startTestApi } from "../test/harness.js";
import { SoftAuthenticator } from "../test/webauthn.js";
import { enroll } from "./enroll.js";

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

/** A paired phone, signed in: the only session that can loosen anything. */
const signedIn = (key = new SoftAuthenticator()) => pairPhone(t, key);

/** A new ASK: each its own subject, so no two dedupe into one action. */
const pending = async () =>
  (
    await t.proposeRaw({
      params: { to: "bob@example.com", subject: ulid(), body: "Hi" },
    })
  ).id;
/** A pending revision of its own content (a new deny policy: it tightens, so it stays pending). */
const pendingRevision = async () =>
  RevisionViewSchema.parse(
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
const events = async (type: string) =>
  (
    await t.sql.query<{ payload: Record<string, unknown> }>(
      "select payload from audit_events where seq > $1 and event_type = $2 order by seq",
      [mark, type],
    )
  ).rows.map((r) => r.payload);

describe("paired phone required", () => {
  it("blocks all six terminal changes and keeps reads, stops and recovery available", async () => {
    const id = await pending();
    const other = await pending();
    const revision = await pendingRevision();
    const first = await signedIn();
    const last = await signedIn();
    expect(
      (await first.browser.fetch("GET", "/kill-switch")).body,
    ).toMatchObject({
      phone_required: true,
    });
    const refused = { status: 403, body: { code: "PHONE_REQUIRED" } };
    expect(await t.approve(id)).toMatchObject(refused);
    expect((await t.get(id)).status).toBe("pending_approval");
    for (const op of ["confirm", "reject"])
      expect(
        await t.user(
          "POST",
          `/policies/revisions/${revision.id}/${op}`,
          await t.reviewed(revision),
        ),
      ).toMatchObject(refused);
    for (const op of ["confirm", "revoke"] as const)
      expect(await t.changeGateway(GATEWAY, op)).toMatchObject(refused);
    expect((await t.user("POST", `/actions/${other}/deny`)).status).toBe(200);
    expect((await t.user("POST", `/actions/${id}/cancel`)).status).toBe(200);
    expect((await t.user("POST", "/kill-switch", { on: true })).status).toBe(
      200,
    );
    const resume = () => t.user("POST", "/kill-switch", { on: false });
    expect(await resume()).toMatchObject(refused);
    expect(await events("action.approved")).toEqual([]);
    expect(await events("policies.rejected")).toEqual([]);
    expect(await events("gateway.revoked")).toEqual([]);
    expect(await events("kill_switch.off")).toEqual([]);
    const remove = (key: string) => t.user("POST", `/passkeys/${key}/revoke`);
    expect((await remove(first.passkeyId)).status).toBe(200);
    expect(await resume()).toMatchObject(refused);
    expect((await remove(last.passkeyId)).status).toBe(200);
    expect((await resume()).status).toBe(200);
  });

  it("refuses a phone decision about a gateway that changed after review", async () => {
    const id = await pending();
    const phone = await signedIn();
    const { body } = await t.user("GET", "/gateways");
    const [gateway] = body as Parameters<typeof gatewayHash>[0][];
    const content_hash = gatewayHash(gateway!);
    const step_up = await phone.stepUp("revoke_gateway", GATEWAY, content_hash);
    t.clock.advance(1);
    await pending();
    const reply = await phone.browser.fetch(
      "POST",
      `/gateways/${GATEWAY}/revoke`,
      {
        step_up,
        content_hash,
      },
    );
    expect(reply.status).toBe(409);
    expect((await t.get(id)).status).toBe("pending_approval");
  });
});

describe("approve", () => {
  it("needs a passkey proof from a session; with one it runs and records how", async () => {
    const phone = await signedIn();
    const id = await pending();
    const bare = await phone.browser.fetch("POST", `/actions/${id}/approve`);
    expect(bare.status).toBe(403);
    expect((await t.get(id)).status).toBe("pending_approval");
    const step_up = await phone.stepUp("approve", id);
    const ok = await phone.browser.fetch("POST", `/actions/${id}/approve`, {
      step_up,
    });
    expect(ok.status).toBe(200);
    expect((await t.get(id)).status).toBe("executing");
    const [approved] = await events("action.approved");
    expect(approved?.via).toBe("passkey");
    expect(approved?.credential).toMatch(/^[0-9a-f]{16}$/);
  });

  it("a proof works once, only for its own action and operation", async () => {
    const phone = await signedIn();
    const approve = (id: string, step_up: unknown) =>
      phone.browser.fetch("POST", `/actions/${id}/approve`, { step_up });
    const [a, b] = [await pending(), await pending()];
    const forA = await phone.stepUp("approve", a);
    expect((await approve(b, forA)).status).toBe(403);
    // Refused once, it is spent: not even its own action takes it now.
    expect((await approve(a, forA)).status).toBe(403);
    const fresh = await phone.stepUp("approve", a);
    expect((await approve(a, fresh)).status).toBe(200);
    expect((await approve(a, fresh)).status).toBe(403);
    const wrongOp = await phone.stepUp(
      "approve",
      "kill-switch",
      "0".repeat(64),
    );
    expect(
      (
        await phone.browser.fetch("POST", "/kill-switch", {
          on: false,
          step_up: wrongOp,
        })
      ).status,
    ).toBe(403);
    expect(await events("auth.step_up.failed")).not.toHaveLength(0);
  });

  it("a proof expires after two minutes", async () => {
    const phone = await signedIn();
    const id = await pending();
    const step_up = await phone.stepUp("approve", id);
    t.clock.advance(2 * 60_000 + 1);
    expect(
      (await phone.browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
        .status,
    ).toBe(403);
  });

  it("a proof without user verification (no biometric or PIN) is refused", async () => {
    const phone = await signedIn();
    const id = await pending();
    phone.authenticator.verified = false;
    const step_up = await phone.stepUp("approve", id);
    expect(
      (await phone.browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
        .status,
    ).toBe(403);
    expect((await t.get(id)).status).toBe("pending_approval");
  });

  it("a forged proof, with the real passkey's id but another key's signature, is refused", async () => {
    const phone = await signedIn();
    const id = await pending();
    const forger = new SoftAuthenticator();
    forger.credentialId = phone.authenticator.credentialId;
    const step_up = await phone.stepUp("approve", id, undefined, {
      authenticator: forger,
    });
    expect(
      (await phone.browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
        .status,
    ).toBe(403);
    expect((await t.get(id)).status).toBe("pending_approval");
  });

  it("a proof from another session or another passkey is refused", async () => {
    const phone = await signedIn();
    const other = await signedIn(new SoftAuthenticator());
    const id = await pending();
    const theirs = await other.stepUp("approve", id);
    expect(
      (
        await phone.browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: theirs,
        })
      ).status,
    ).toBe(403);
    const shown = await phone.paramsHash(id);
    const begun = await phone.challenge("approve", id, shown);
    expect(
      (
        await phone.browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: phone.answer(begun, "approve", id, shown, {
            authenticator: new SoftAuthenticator(),
          }),
        })
      ).status,
    ).toBe(403);
    expect((await t.get(id)).status).toBe("pending_approval");
  });

  it("synced passkeys report counter 0 every time, and still pass", async () => {
    const phone = await signedIn();
    expect(phone.authenticator.counter).toBe(0);
    for (let i = 0; i < 2; i++) {
      const id = await pending();
      const step_up = await phone.stepUp("approve", id);
      expect(
        (
          await phone.browser.fetch("POST", `/actions/${id}/approve`, {
            step_up,
          })
        ).status,
      ).toBe(200);
    }
  });

  it("an action that expired meanwhile is a 409, and the proof is spent", async () => {
    const phone = await signedIn();
    const id = await pending();
    const step_up = await phone.stepUp("approve", id);
    await t.sql.query(
      "update actions set expires_at = now() - interval '1 minute' where id = $1",
      [id],
    );
    const late = await phone.browser.fetch("POST", `/actions/${id}/approve`, {
      step_up,
    });
    expect(late.status).toBe(409);
    expect(
      (await phone.browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
        .status,
    ).toBe(403);
  });

  it("the approver key's holder needs no proof; the audit says so", async () => {
    const id = await pending();
    expect((await t.approve(id)).status).toBe(200);
    const [approved] = await events("action.approved");
    expect(approved).toMatchObject({ via: "token" });
    expect(
      (await t.user("POST", "/step-up", { op: "approve", target: id })).status,
    ).toBe(400);
  });

  it("garbage proofs are refused without a server error", async () => {
    const phone = await signedIn();
    const id = await pending();
    for (const step_up of [
      null,
      "x",
      { id: ulid() },
      { id: ulid(), response: {} },
      { id: ulid(), response: { id: "x" }, device: "x" },
      { id: ulid(), response: { id: "x" }, device: { key: "x" } },
      [],
    ])
      expect(
        (
          await phone.browser.fetch("POST", `/actions/${id}/approve`, {
            step_up,
          })
        ).status,
      ).toBe(403);
  });
});

describe("the other loosening operations", () => {
  it("kill switch: on needs no proof, off needs one", async () => {
    const phone = await signedIn();
    expect(
      (await phone.browser.fetch("POST", "/kill-switch", { on: true })).status,
    ).toBe(200);
    expect(
      (await phone.browser.fetch("POST", "/kill-switch", { on: false })).status,
    ).toBe(403);
    const step_up = await phone.stepUp("kill_switch_off", "kill-switch");
    expect(
      (
        await phone.browser.fetch("POST", "/kill-switch", {
          on: false,
          step_up,
        })
      ).status,
    ).toBe(200);
    expect((await t.user("GET", "/kill-switch")).body).toEqual({
      kill_switch: false,
    });
    expect(await events("kill_switch.off")).toEqual([
      expect.objectContaining({ via: "passkey", channel: "phone" }),
    ]);
  });

  it("confirming a revision binds the proof to the content hash you reviewed", async () => {
    const phone = await signedIn();
    const revision = await pendingRevision();
    const path = `/policies/revisions/${revision.id}/confirm`;
    const forOther = await phone.stepUp(
      "confirm_revision",
      revision.id,
      "0".repeat(64),
    );
    expect(
      (
        await phone.browser.fetch("POST", path, {
          ...(await t.reviewed(revision)),
          step_up: forOther,
        })
      ).status,
    ).toBe(403);
    const step_up = await phone.stepUp(
      "confirm_revision",
      revision.id,
      revision.content_hash,
    );
    const ok = await phone.browser.fetch("POST", path, {
      ...(await t.reviewed(revision)),
      step_up,
    });
    expect(ok.status).toBe(200);
    expect(await events("policies.confirmed")).toEqual([
      expect.objectContaining({ via: "passkey" }),
    ]);
  });

  it("confirming and revoking a gateway each need a proof (revoking separates its limit counters)", async () => {
    const phone = await signedIn();
    const gw = ulid();
    await t.sql.query(
      "insert into gateways (id, first_seen_at, last_seen_at) values ($1, now(), now())",
      [gw],
    );
    expect(
      (await phone.browser.fetch("POST", `/gateways/${gw}/confirm`)).status,
    ).toBe(403);
    const unbound = await phone.stepUp("confirm_gateway", gw);
    expect(
      (
        await phone.browser.fetch("POST", `/gateways/${gw}/confirm`, {
          step_up: unbound,
        })
      ).status,
    ).toBe(403);
    expect((await phone.changeGateway(gw, "confirm")).status).toBe(200);
    expect(
      (await phone.browser.fetch("POST", `/gateways/${gw}/revoke`)).status,
    ).toBe(403);
    const { rows } = await t.sql.query<{ confirmed_at: Date | null }>(
      "select confirmed_at from gateways where id = $1",
      [gw],
    );
    expect(rows[0]?.confirmed_at).not.toBeNull();
    expect((await phone.changeGateway(gw, "revoke")).status).toBe(200);
    expect(await events("gateway.revoked")).toEqual([
      expect.objectContaining({ gateway_id: gw, via: "passkey" }),
    ]);
  });

  it("rejecting a pending revision needs a proof: its denies and limits stop applying", async () => {
    const phone = await signedIn();
    const revision = await pendingRevision();
    const path = `/policies/revisions/${revision.id}/reject`;
    expect((await phone.browser.fetch("POST", path)).status).toBe(403);
    expect(
      (
        (await t.user("GET", "/policies/effective")).body as {
          pending_revisions: string[];
        }
      ).pending_revisions,
    ).toEqual([revision.id]);
    const reject = async (content_hash: string) =>
      phone.browser.fetch("POST", path, {
        ...(await t.reviewed({ content_hash })),
        step_up: await phone.stepUp(
          "reject_revision",
          revision.id,
          content_hash,
        ),
      });
    expect((await reject("0".repeat(64))).status).toBe(409);
    expect((await reject(revision.content_hash)).status).toBe(200);
    expect(await events("policies.rejected")).toEqual([
      expect.objectContaining({ revision_id: revision.id, via: "passkey" }),
    ]);
  });

  it("tightening needs only the session (deny, cancel, kill switch on); a deny with the phone's proof says device", async () => {
    const phone = await signedIn();
    expect(
      (await phone.browser.fetch("POST", `/actions/${await pending()}/deny`))
        .status,
    ).toBe(200);
    expect(
      (await phone.request("POST", `/actions/${await pending()}/deny`)).status,
    ).toBe(200);
    expect(
      (await phone.browser.fetch("POST", `/actions/${await pending()}/cancel`))
        .status,
    ).toBe(200);
    expect(
      (await phone.browser.fetch("POST", "/kill-switch", { on: true })).status,
    ).toBe(200);
    expect(await events("action.denied")).toEqual([
      expect.objectContaining({ via: "session" }),
      expect.objectContaining({ via: "device" }),
    ]);
    expect(await events("kill_switch.on")).toEqual([
      expect.objectContaining({ via: "session" }),
    ]);
    const cancelled = await events("action.cancelled");
    expect(cancelled.length).toBeGreaterThan(0);
    for (const event of cancelled)
      expect(event).toMatchObject({ via: "session" });
  });

  it("the approver key's token is recorded as via token on every approver action", async () => {
    await t.user("POST", `/actions/${await pending()}/deny`);
    await t.user("POST", `/actions/${await pending()}/cancel`);
    const revision = await pendingRevision();
    await t.user(
      "POST",
      `/policies/revisions/${revision.id}/reject`,
      await t.reviewed(revision),
    );
    await t.changeGateway(GATEWAY, "revoke");
    await t.user("POST", "/kill-switch", { on: true });
    await t.user("POST", "/kill-switch", { on: false });
    for (const type of [
      "action.denied",
      "action.cancelled",
      "policies.rejected",
      "gateway.revoked",
      "kill_switch.on",
      "kill_switch.off",
      "auth.enrollment.issued",
    ]) {
      if (type === "auth.enrollment.issued")
        await enroll({
          apiUrl: t.base,
          approverSecret: t.approverSecret,
          serviceSecret: t.env.serviceSecret,
        });
      const found = await events(type);
      expect(found.length, type).toBeGreaterThan(0);
      for (const event of found)
        expect(event, type).toMatchObject({ via: "token" });
    }
  });

  it("the minute sweep deletes used and expired challenges, keeping live ones", async () => {
    const phone = await signedIn();
    const id = await pending();
    const step_up = await phone.stepUp("approve", id);
    await phone.browser.fetch("POST", `/actions/${id}/approve`, { step_up });
    await phone.challenge("approve", ulid());
    t.clock.advance(2 * 60_000 + 1);
    const live = await phone.challenge("approve", ulid());
    await t.sweep();
    const { rows } = await t.sql.query<{ id: string }>(
      "select id from auth_step_ups",
    );
    expect(rows.map((r) => r.id)).toEqual([live.id]);
  });

  it("a session may ask for ten challenges a minute: past that 429, and nothing is created or dropped", async () => {
    const phone = await signedIn();
    const id = await pending();
    const shown = await phone.paramsHash(id);
    const ask = () =>
      phone.request("POST", "/step-up", {
        op: "approve",
        target: id,
        content_hash: shown,
      });
    const asked: Challenge[] = [];
    for (let i = 0; i < 10; i++) {
      const begun = await ask();
      expect(begun.status).toBe(200);
      asked.push(begun.body as Challenge);
    }
    const open = async () =>
      (
        await t.sql.query<{ id: string }>(
          "select id from auth_step_ups where consumed_at is null order by id",
        )
      ).rows.map((r) => r.id);
    const kept = await open();
    expect(kept).toEqual(asked.slice(5).map((a) => a.id));
    // A flood past the budget: refused, and it evicts nothing.
    for (let i = 0; i < 20; i++) {
      const refused = await ask();
      expect(refused.status).toBe(429);
      expect(JSON.stringify(refused.body)).toContain("wait a minute");
    }
    // Junk counts too.
    expect((await phone.request("POST", "/step-up", { op: "x" })).status).toBe(
      429,
    );
    expect(await open()).toEqual(kept);
    // The newest challenge from within the budget still works.
    expect(
      (
        await phone.browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: phone.answer(asked[9]!, "approve", id, shown),
        })
      ).status,
    ).toBe(200);
    // A new sign-in has a budget of its own, and the next minute this one has a new one.
    const other = await signedIn();
    expect(
      (
        await other.request("POST", "/step-up", {
          op: "approve",
          target: ulid(),
        })
      ).status,
    ).toBe(200);
    t.clock.advance(60_000);
    expect(
      (
        await phone.request("POST", "/step-up", {
          op: "approve",
          target: ulid(),
        })
      ).status,
    ).toBe(200);
  });

  it("drops only the asking session's own challenges: another session's flood leaves yours alone", async () => {
    const a = await signedIn();
    const b = await signedIn();
    const id = await pending();
    const shown = await a.paramsHash(id);
    const begun = await a.challenge("approve", id, shown);
    for (let i = 0; i < 6; i++) await b.challenge("approve", ulid());
    expect(
      (
        await a.browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: a.answer(begun, "approve", id, shown),
        })
      ).status,
    ).toBe(200);
  });

  it("keeps a session's five newest unanswered challenges; asking for more drops the oldest", async () => {
    const phone = await signedIn();
    const id = await pending();
    const shown = await phone.paramsHash(id);
    const asked: Challenge[] = [];
    for (let i = 0; i < 7; i++)
      asked.push(await phone.challenge("approve", id, shown));
    const { rows } = await t.sql.query<{ id: string }>(
      "select id from auth_step_ups where consumed_at is null order by id",
    );
    expect(rows.map((r) => r.id)).toEqual(asked.slice(2).map((a) => a.id));
    const approve = (n: number) =>
      phone.browser.fetch("POST", `/actions/${id}/approve`, {
        step_up: phone.answer(asked[n]!, "approve", id, shown),
      });
    expect((await approve(0)).status).toBe(403);
    expect((await approve(6)).status).toBe(200);
  });

  it("failed proofs past ten a minute get 429 and one summary; a correct proof still passes", async () => {
    const phone = await signedIn();
    const id = await pending();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      // Within the challenge budget: real challenges, some for a proof that answers none.
      const forged =
        i < 6
          ? await phone.stepUp("approve", id, undefined, {
              authenticator: new SoftAuthenticator(),
            })
          : {
              id: ulid(),
              response: new SoftAuthenticator().assert(
                { challenge: "bm9uZQ" },
                phone.browser.origin,
              ),
            };
      // The user's passkey id, someone else's signature.
      forged.response.id = phone.authenticator.id;
      forged.response.rawId = phone.authenticator.id;
      statuses.push(
        (
          await phone.browser.fetch("POST", `/actions/${id}/approve`, {
            step_up: forged,
          })
        ).status,
      );
    }
    expect(statuses).toEqual([...Array<number>(10).fill(403), 429, 429]);
    const step_up = await phone.stepUp("approve", id);
    expect(
      (await phone.browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
        .status,
    ).toBe(200);
    expect(await events("auth.step_up.failed")).toHaveLength(10);
    t.clock.advance(60_000);
    await t.sweep();
    expect(await events("auth.step_up.failures")).toEqual([
      expect.objectContaining({
        session: expect.stringMatching(/^[0-9a-f]{16}$/) as unknown,
        count: 12,
        recorded: 10,
      }),
    ]);
  });
});

describe("desktop sessions never loosen", () => {
  it("a desktop session cannot approve or loosen anything, even with a passkey; the approver key still can", async () => {
    const { browser, key } = await signedInBrowser(t);
    const id = await pending();
    const begun = await browser.fetch("POST", "/step-up", {
      op: "approve",
      target: id,
    });
    expect(begun.status).toBe(403);
    expect(begun.body).toMatchObject({ code: "DEVICE_KEY" });
    expect(
      (
        await browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: { id: ulid(), response: { id: "x" } },
        })
      ).status,
    ).toBe(403);
    expect(
      (await browser.fetch("POST", "/kill-switch", { on: false })).status,
    ).toBe(403);
    // Reading and tightening still work from the desktop.
    expect((await browser.fetch("GET", `/actions/${id}`)).status).toBe(200);
    expect(
      (await browser.fetch("POST", `/actions/${await pending()}/deny`)).status,
    ).toBe(200);
    // A challenge in the desktop's own session (no API makes one now; say, from before the
    // upgrade): a correct passkey proof for it is refused, for want of a device key.
    const { rows } = await t.sql.query<{ id: string }>(
      "select id from auth_session",
    );
    const challenge = Buffer.from(ulid()).toString("base64url");
    const stepUpId = ulid();
    await t.sql.query(
      "insert into auth_step_ups (id, session_id, op, target, content_hash, challenge, created_at, expires_at) values ($1, $2, 'approve', $3, $4, $5, $6, $7)",
      [
        stepUpId,
        rows[0]?.id,
        id,
        "0".repeat(64),
        challenge,
        new Date(t.clock.now()),
        new Date(t.clock.now() + 60_000),
      ],
    );
    const refused = await browser.fetch("POST", `/actions/${id}/approve`, {
      step_up: {
        id: stepUpId,
        response: key.assert({ challenge }, browser.origin),
      },
    });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: "DEVICE_KEY" });
    expect((await t.get(id)).status).toBe("pending_approval");
    expect((await t.approve(id)).status).toBe(200);
  });
});
