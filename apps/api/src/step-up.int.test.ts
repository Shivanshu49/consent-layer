import { RevisionViewSchema } from "@consent-layer/core";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Browser } from "../test/browser.js";
import { signedInBrowser } from "../test/enrol.js";
import { GATEWAY, type TestApi, startTestApi } from "../test/harness.js";
import {
  type AuthenticationOptions,
  SoftAuthenticator,
} from "../test/webauthn.js";
import { enroll } from "./enroll.js";
import type { LooseningOp } from "./step-up.js";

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

const signedIn = (key = new SoftAuthenticator()) => signedInBrowser(t, key);

type Op = LooseningOp;

/** Asks for a challenge and answers it with `key`: the proof a loosening request carries. */
async function proof(
  browser: Browser,
  key: SoftAuthenticator,
  op: Op,
  target: string,
  content_hash?: string,
) {
  const begun = await browser.fetch("POST", "/step-up", {
    op,
    target,
    ...(content_hash ? { content_hash } : {}),
  });
  expect(begun.status).toBe(200);
  const { id, options } = begun.body as {
    id: string;
    options: AuthenticationOptions;
  };
  return { id, response: key.assert(options, browser.origin) };
}

/** A new ASK: each its own subject, so no two dedupe into one action. */
const pending = async () =>
  (
    await t.propose({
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

describe("approve", () => {
  it("needs a passkey proof from a session; with one it runs and records how", async () => {
    const { browser, key } = await signedIn();
    const id = await pending();
    const bare = await browser.fetch("POST", `/actions/${id}/approve`);
    expect(bare.status).toBe(403);
    expect((await t.get(id)).status).toBe("pending_approval");
    const step_up = await proof(browser, key, "approve", id);
    const ok = await browser.fetch("POST", `/actions/${id}/approve`, {
      step_up,
    });
    expect(ok.status).toBe(200);
    expect((await t.get(id)).status).toBe("executing");
    const [approved] = await events("action.approved");
    expect(approved?.via).toBe("passkey");
    expect(approved?.credential).toMatch(/^[0-9a-f]{16}$/);
  });

  it("a proof works once, only for its own action and operation", async () => {
    const { browser, key } = await signedIn();
    const [a, b] = [await pending(), await pending()];
    const forA = await proof(browser, key, "approve", a);
    expect(
      (await browser.fetch("POST", `/actions/${b}/approve`, { step_up: forA }))
        .status,
    ).toBe(403);
    // Refused once, it is spent: not even its own action takes it now.
    expect(
      (await browser.fetch("POST", `/actions/${a}/approve`, { step_up: forA }))
        .status,
    ).toBe(403);
    const fresh = await proof(browser, key, "approve", a);
    expect(
      (await browser.fetch("POST", `/actions/${a}/approve`, { step_up: fresh }))
        .status,
    ).toBe(200);
    expect(
      (await browser.fetch("POST", `/actions/${a}/approve`, { step_up: fresh }))
        .status,
    ).toBe(403);
    const wrongOp = await proof(browser, key, "approve", "kill-switch");
    expect(
      (
        await browser.fetch("POST", "/kill-switch", {
          on: false,
          step_up: wrongOp,
        })
      ).status,
    ).toBe(403);
    expect(await events("auth.step_up.failed")).not.toHaveLength(0);
  });

  it("a proof expires after two minutes", async () => {
    const { browser, key } = await signedIn();
    const id = await pending();
    const step_up = await proof(browser, key, "approve", id);
    t.clock.advance(2 * 60_000 + 1);
    expect(
      (await browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
        .status,
    ).toBe(403);
  });

  it("a proof without user verification (no biometric or PIN) is refused", async () => {
    const { browser, key } = await signedIn();
    const id = await pending();
    key.verified = false;
    const step_up = await proof(browser, key, "approve", id);
    expect(
      (await browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
        .status,
    ).toBe(403);
    expect((await t.get(id)).status).toBe("pending_approval");
  });

  it("a forged proof, with the real passkey's id but another key's signature, is refused", async () => {
    const { browser, key } = await signedIn();
    const id = await pending();
    const forger = new SoftAuthenticator();
    forger.credentialId = key.credentialId;
    const step_up = await proof(browser, forger, "approve", id);
    expect(
      (await browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
        .status,
    ).toBe(403);
    expect((await t.get(id)).status).toBe("pending_approval");
  });

  it("a proof from another session or another passkey is refused", async () => {
    const { browser } = await signedIn();
    const other = await signedIn(new SoftAuthenticator());
    const id = await pending();
    const theirs = await proof(other.browser, other.key, "approve", id);
    expect(
      (
        await browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: theirs,
        })
      ).status,
    ).toBe(403);
    const begun = await browser.fetch("POST", "/step-up", {
      op: "approve",
      target: id,
    });
    const { id: challenge, options } = begun.body as {
      id: string;
      options: AuthenticationOptions;
    };
    const stranger = new SoftAuthenticator();
    expect(
      (
        await browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: {
            id: challenge,
            response: stranger.assert(options, browser.origin),
          },
        })
      ).status,
    ).toBe(403);
    expect((await t.get(id)).status).toBe("pending_approval");
  });

  it("synced passkeys report counter 0 every time, and still pass", async () => {
    const { browser, key } = await signedIn();
    expect(key.counter).toBe(0);
    for (let i = 0; i < 2; i++) {
      const id = await pending();
      const step_up = await proof(browser, key, "approve", id);
      expect(
        (await browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
          .status,
      ).toBe(200);
    }
  });

  it("an action that expired meanwhile is a 409, and the proof is spent", async () => {
    const { browser, key } = await signedIn();
    const id = await pending();
    const step_up = await proof(browser, key, "approve", id);
    await t.sql.query(
      "update actions set expires_at = now() - interval '1 minute' where id = $1",
      [id],
    );
    const late = await browser.fetch("POST", `/actions/${id}/approve`, {
      step_up,
    });
    expect(late.status).toBe(409);
    expect(
      (await browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
        .status,
    ).toBe(403);
  });

  it("the approver key's holder needs no proof; the audit says so", async () => {
    const id = await pending();
    expect((await t.user("POST", `/actions/${id}/approve`)).status).toBe(200);
    const [approved] = await events("action.approved");
    expect(approved).toMatchObject({ via: "token" });
    expect(
      (await t.user("POST", "/step-up", { op: "approve", target: id })).status,
    ).toBe(400);
  });

  it("garbage proofs are refused without a server error", async () => {
    const { browser } = await signedIn();
    const id = await pending();
    for (const step_up of [
      null,
      "x",
      { id: ulid() },
      { id: ulid(), response: {} },
      [],
    ])
      expect(
        (await browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
          .status,
      ).toBe(403);
  });
});

describe("the other loosening operations", () => {
  it("kill switch: on needs no proof, off needs one", async () => {
    const { browser, key } = await signedIn();
    expect(
      (await browser.fetch("POST", "/kill-switch", { on: true })).status,
    ).toBe(200);
    expect(
      (await browser.fetch("POST", "/kill-switch", { on: false })).status,
    ).toBe(403);
    const step_up = await proof(browser, key, "kill_switch_off", "kill-switch");
    expect(
      (await browser.fetch("POST", "/kill-switch", { on: false, step_up }))
        .status,
    ).toBe(200);
    expect((await t.user("GET", "/kill-switch")).body).toEqual({
      kill_switch: false,
    });
    expect(await events("kill_switch.off")).toEqual([
      expect.objectContaining({ via: "passkey" }),
    ]);
  });

  it("confirming a revision binds the proof to the content hash you reviewed", async () => {
    const { browser, key } = await signedIn();
    const revision = await pendingRevision();
    const path = `/policies/revisions/${revision.id}/confirm`;
    const otherHash = "0".repeat(64);
    const forOther = await proof(
      browser,
      key,
      "confirm_revision",
      revision.id,
      otherHash,
    );
    expect(
      (
        await browser.fetch("POST", path, {
          content_hash: revision.content_hash,
          step_up: forOther,
        })
      ).status,
    ).toBe(403);
    const step_up = await proof(
      browser,
      key,
      "confirm_revision",
      revision.id,
      revision.content_hash,
    );
    const ok = await browser.fetch("POST", path, {
      content_hash: revision.content_hash,
      step_up,
    });
    expect(ok.status).toBe(200);
    expect(await events("policies.confirmed")).toEqual([
      expect.objectContaining({ via: "passkey" }),
    ]);
  });

  it("confirming and revoking a gateway each need a proof (revoking separates its limit counters)", async () => {
    const { browser, key } = await signedIn();
    const gw = ulid();
    await t.sql.query(
      "insert into gateways (id, first_seen_at, last_seen_at) values ($1, now(), now())",
      [gw],
    );
    expect(
      (await browser.fetch("POST", `/gateways/${gw}/confirm`)).status,
    ).toBe(403);
    const step_up = await proof(browser, key, "confirm_gateway", gw);
    expect(
      (await browser.fetch("POST", `/gateways/${gw}/confirm`, { step_up }))
        .status,
    ).toBe(200);
    expect((await browser.fetch("POST", `/gateways/${gw}/revoke`)).status).toBe(
      403,
    );
    const { rows } = await t.sql.query<{ confirmed_at: Date | null }>(
      "select confirmed_at from gateways where id = $1",
      [gw],
    );
    expect(rows[0]?.confirmed_at).not.toBeNull();
    const revoke = await proof(browser, key, "revoke_gateway", gw);
    expect(
      (
        await browser.fetch("POST", `/gateways/${gw}/revoke`, {
          step_up: revoke,
        })
      ).status,
    ).toBe(200);
    expect(await events("gateway.revoked")).toEqual([
      expect.objectContaining({ gateway_id: gw, via: "passkey" }),
    ]);
  });

  it("rejecting a pending revision needs a proof: its denies and limits stop applying", async () => {
    const { browser, key } = await signedIn();
    const revision = await pendingRevision();
    const path = `/policies/revisions/${revision.id}/reject`;
    expect((await browser.fetch("POST", path)).status).toBe(403);
    expect(
      (
        (await t.user("GET", "/policies/effective")).body as {
          pending_revisions: string[];
        }
      ).pending_revisions,
    ).toEqual([revision.id]);
    const step_up = await proof(browser, key, "reject_revision", revision.id);
    expect((await browser.fetch("POST", path, { step_up })).status).toBe(200);
    expect(await events("policies.rejected")).toEqual([
      expect.objectContaining({ revision_id: revision.id, via: "passkey" }),
    ]);
  });

  it("tightening needs only the session (deny, cancel), and the audit says it was a session", async () => {
    const { browser } = await signedIn();
    expect(
      (await browser.fetch("POST", `/actions/${await pending()}/deny`)).status,
    ).toBe(200);
    expect(
      (await browser.fetch("POST", `/actions/${await pending()}/cancel`))
        .status,
    ).toBe(200);
    expect(
      (await browser.fetch("POST", "/kill-switch", { on: true })).status,
    ).toBe(200);
    expect(await events("action.denied")).toEqual([
      expect.objectContaining({ via: "session" }),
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
    await t.user("POST", `/policies/revisions/${revision.id}/reject`);
    await t.user("POST", `/gateways/${GATEWAY}/revoke`);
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
        await enroll({ apiUrl: t.base, approverSecret: t.env.approverSecret });
      const found = await events(type);
      expect(found.length, type).toBeGreaterThan(0);
      for (const event of found)
        expect(event, type).toMatchObject({ via: "token" });
    }
  });

  it("the minute sweep deletes used and expired challenges, keeping live ones", async () => {
    const { browser, key } = await signedIn();
    const id = await pending();
    const step_up = await proof(browser, key, "approve", id);
    await browser.fetch("POST", `/actions/${id}/approve`, { step_up });
    await browser.fetch("POST", "/step-up", { op: "approve", target: ulid() });
    t.clock.advance(2 * 60_000 + 1);
    const live = await browser.fetch("POST", "/step-up", {
      op: "approve",
      target: ulid(),
    });
    await t.sweep();
    const { rows } = await t.sql.query<{ id: string }>(
      "select id from auth_step_ups",
    );
    expect(rows.map((r) => r.id)).toEqual([(live.body as { id: string }).id]);
  });

  it("a session may ask for ten challenges a minute: past that 429, and nothing is created or dropped", async () => {
    const { browser, key } = await signedIn();
    const id = await pending();
    const ask = () =>
      browser.fetch("POST", "/step-up", { op: "approve", target: id });
    const asked: { id: string; options: AuthenticationOptions }[] = [];
    for (let i = 0; i < 10; i++) {
      const begun = await ask();
      expect(begun.status).toBe(200);
      asked.push(begun.body as { id: string; options: AuthenticationOptions });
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
    expect((await browser.fetch("POST", "/step-up", { op: "x" })).status).toBe(
      429,
    );
    expect(await open()).toEqual(kept);
    // The newest challenge from within the budget still works.
    const last = asked[9];
    expect(
      (
        await browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: {
            id: last?.id,
            response: key.assert(
              last?.options ?? { challenge: "" },
              browser.origin,
            ),
          },
        })
      ).status,
    ).toBe(200);
    // A new sign-in has a budget of its own, and the next minute this one has a new one.
    const other = await signedIn();
    expect(
      (
        await other.browser.fetch("POST", "/step-up", {
          op: "approve",
          target: ulid(),
        })
      ).status,
    ).toBe(200);
    t.clock.advance(60_000);
    expect(
      (
        await browser.fetch("POST", "/step-up", {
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
    const begun = await a.browser.fetch("POST", "/step-up", {
      op: "approve",
      target: id,
    });
    expect(begun.status).toBe(200);
    for (let i = 0; i < 6; i++)
      expect(
        (
          await b.browser.fetch("POST", "/step-up", {
            op: "approve",
            target: ulid(),
          })
        ).status,
      ).toBe(200);
    const { id: challenge, options } = begun.body as {
      id: string;
      options: AuthenticationOptions;
    };
    expect(
      (
        await a.browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: {
            id: challenge,
            response: a.key.assert(options, a.browser.origin),
          },
        })
      ).status,
    ).toBe(200);
  });

  it("keeps a session's five newest unanswered challenges; asking for more drops the oldest", async () => {
    const { browser, key } = await signedIn();
    const id = await pending();
    const asked: { id: string; options: AuthenticationOptions }[] = [];
    for (let i = 0; i < 7; i++) {
      const begun = await browser.fetch("POST", "/step-up", {
        op: "approve",
        target: id,
      });
      expect(begun.status).toBe(200);
      asked.push(begun.body as { id: string; options: AuthenticationOptions });
    }
    const { rows } = await t.sql.query<{ id: string }>(
      "select id from auth_step_ups where consumed_at is null order by id",
    );
    expect(rows.map((r) => r.id)).toEqual(asked.slice(2).map((a) => a.id));
    const answer = (n: number) => ({
      id: asked[n]?.id ?? "",
      response: key.assert(
        asked[n]?.options ?? { challenge: "" },
        browser.origin,
      ),
    });
    expect(
      (
        await browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: answer(0),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: answer(6),
        })
      ).status,
    ).toBe(200);
  });

  it("failed proofs past ten a minute get 429 and one summary; a correct proof still passes", async () => {
    const { browser, key } = await signedIn();
    const id = await pending();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      // Within the challenge budget: real challenges, some for a proof that answers none.
      const forged =
        i < 6
          ? await proof(browser, new SoftAuthenticator(), "approve", id)
          : {
              id: ulid(),
              response: new SoftAuthenticator().assert(
                { challenge: "bm9uZQ" },
                browser.origin,
              ),
            };
      // The user's passkey id, someone else's signature.
      forged.response.id = key.id;
      forged.response.rawId = key.id;
      statuses.push(
        (
          await browser.fetch("POST", `/actions/${id}/approve`, {
            step_up: forged,
          })
        ).status,
      );
    }
    expect(statuses).toEqual([...Array<number>(10).fill(403), 429, 429]);
    const step_up = await proof(browser, key, "approve", id);
    expect(
      (await browser.fetch("POST", `/actions/${id}/approve`, { step_up }))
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

describe("CONSENT_BROWSER_APPROVALS=off, the default", () => {
  let off: TestApi;
  beforeAll(async () => {
    off = await startTestApi({
      env: { browserApprovals: false },
      freshDatabase: true,
    });
  });
  afterAll(() => off.close());

  it("a session cannot approve or loosen anything, even with a passkey; the approver key still can", async () => {
    await off.reset();
    const { browser, key } = await signedInBrowser(off);
    const id = (
      await off.propose({
        params: { to: "bob@example.com", subject: ulid(), body: "Hi" },
      })
    ).id;
    const begun = await browser.fetch("POST", "/step-up", {
      op: "approve",
      target: id,
    });
    expect(begun.status).toBe(403);
    expect(JSON.stringify(begun.body)).toContain(
      "CONSENT_BROWSER_APPROVALS=off",
    );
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
    // Reading and tightening still work from the browser.
    expect((await browser.fetch("GET", `/actions/${id}`)).status).toBe(200);
    expect((await browser.fetch("POST", `/actions/${id}/deny`)).status).toBe(
      200,
    );
    const again = (
      await off.propose({
        params: { to: "bob@example.com", subject: ulid(), body: "Hi" },
      })
    ).id;
    // A challenge made before the switch went off (say, before a restart): a correct proof for
    // it is refused too.
    const { rows } = await off.sql.query<{ id: string }>(
      "select id from auth_session",
    );
    const challenge = Buffer.from(ulid()).toString("base64url");
    const stepUpId = ulid();
    await off.sql.query(
      "insert into auth_step_ups (id, session_id, op, target, challenge, created_at, expires_at) values ($1, $2, 'approve', $3, $4, $5, $6)",
      [
        stepUpId,
        rows[0]?.id,
        again,
        challenge,
        new Date(off.clock.now()),
        new Date(off.clock.now() + 60_000),
      ],
    );
    const valid = {
      id: stepUpId,
      response: key.assert({ challenge }, browser.origin),
    };
    expect(
      (
        await browser.fetch("POST", `/actions/${again}/approve`, {
          step_up: valid,
        })
      ).status,
    ).toBe(403);
    expect((await off.get(again)).status).toBe("pending_approval");
    expect((await off.user("POST", `/actions/${again}/approve`)).status).toBe(
      200,
    );
  });

  it("starting with browser approvals on is recorded in the audit log every time; off records nothing", async () => {
    const recorded = (api: TestApi) =>
      api.sql
        .query<{ actor: string; payload: unknown }>(
          "select actor, payload from audit_events where event_type = 'settings.browser_approvals'",
        )
        .then((r) => r.rows);
    expect(await recorded(off)).toEqual([]);
    const on = await startTestApi({
      env: { browserApprovals: true },
      freshDatabase: true,
    });
    try {
      expect(await recorded(on)).toEqual([
        {
          actor: "system",
          payload: { on: true, source: "CONSENT_BROWSER_APPROVALS" },
        },
      ]);
    } finally {
      await on.close();
    }
  });
});
