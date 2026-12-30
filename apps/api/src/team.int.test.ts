import "reflect-metadata";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Browser, codeOf } from "../test/browser.js";
import { pairPhone, signedInBrowser } from "../test/enrol.js";
import {
  GATEWAY,
  OTHER_GATEWAY,
  type TestApi,
  startTestApi,
} from "../test/harness.js";
import type { ActionView } from "./actions.service.js";
import { ROLE_REFUSED } from "./http.js";

let t: TestApi;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t.close());

type Phone = Awaited<ReturnType<typeof pairPhone>>;
const TWO = {
  id: "two-people",
  effect: "ask" as const,
  action: "gmail.*",
  when: [],
  people: 2,
};

const member = async (name: string, role: string) => {
  const { status, body } = await t.user("POST", "/team/members", {
    name,
    email: `${name.toLowerCase()}@example.com`,
    role,
  });
  expect(status).toBe(200);
  t.clock.advance(1);
  return (body as { id: string }).id;
};
const events = async (type: string) =>
  (
    await t.sql.query<{ payload: Record<string, unknown> }>(
      "select payload from audit_events where event_type = $1 order by seq desc",
      [type],
    )
  ).rows.map((r) => r.payload);
const approve = async (phone: Phone, id: string) =>
  phone.browser.fetch("POST", `/actions/${id}/approve`, {
    step_up: await phone.stepUp("approve", id),
  });
/** An action that two people must approve. */
const held = async () => {
  await t.rules({ policies: [TWO], limits: [] });
  const { id, status, rule_id, reason } = await t.proposeRaw({
    params: { to: "bob@example.com", subject: String(t.clock.now()) },
  });
  expect(status).toBe("pending_approval");
  expect(rule_id).toBe("risk_tier");
  expect(reason).toContain("2 people must approve it");
  t.clock.advance(1);
  return id;
};
const upload = async (policies: unknown[], gateway_id = OTHER_GATEWAY) =>
  (
    await t.call("POST", "/policies/revisions", {
      gateway_id,
      policies,
      limits: [],
    })
  ).body as { id: string; content_hash: string; status: string };

describe("without a team", () => {
  it("has only the owner, and nobody can be added", async () => {
    await t.reset();
    expect((await t.user("GET", "/team")).body).toMatchObject({
      name: null,
      people: [{ id: "owner", role: "owner", phone: false }],
    });
    const added = await t.user("POST", "/team/members", {
      name: "Asha",
      email: "asha@example.com",
      role: "admin",
    });
    expect(added.status).toBe(409);
  });

  it("asks one person, and stores no approvals", async () => {
    await t.reset();
    const { id } = await t.propose();
    const { status, body } = await t.approve(id);
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "executing" });
    expect(body).not.toHaveProperty("approvals");
    const { rows } = await t.sql.query("select 1 from approvals");
    expect(rows).toEqual([]);
  });

  it("lets nobody alone get past a policy for two people, and one person can still change the rules", async () => {
    await t.reset();
    const id = await held();
    expect((await t.approve(id)).body).toMatchObject({
      status: "pending_approval",
      approvals: { needed: 2, by: ["Owner"], you: true },
    });
    expect((await t.approve(id)).status).toBe(409);
    expect((await t.claim()).actions).toEqual([]);
    await t.rules({ policies: [], limits: [] });
    // It asked for two people when it was proposed, and that stays.
    expect((await t.approve(id)).status).toBe(409);
  });
});

describe("a team", () => {
  let asha: string;
  let ben: string;
  let chen: string;
  beforeEach(async () => {
    await t.reset();
    expect((await t.user("POST", "/team", { name: "Example" })).status).toBe(
      200,
    );
    asha = await member("Asha", "admin");
    ben = await member("Ben", "approver");
    chen = await member("Chen", "auditor");
  });

  it("starts once, and an address is in it once", async () => {
    expect((await t.user("POST", "/team", { name: "Other" })).status).toBe(409);
    for (const email of ["asha@example.com", "ASHA@example.com"])
      expect(
        (
          await t.user("POST", "/team/members", {
            name: "Asha",
            email,
            role: "auditor",
          })
        ).status,
      ).toBe(409);
    for (const name of ["", "A\u202eb", "x".repeat(81), "a\nb"])
      expect(
        (
          await t.user("POST", "/team/members", {
            name,
            email: "new@example.com",
            role: "auditor",
          })
        ).status,
      ).toBe(400);
    const { body } = await t.user("GET", "/team");
    expect(body).toMatchObject({
      name: "Example",
      people: [
        { name: "Owner" },
        { name: "Asha", email: "asha@example.com", role: "admin" },
        { name: "Ben", role: "approver" },
        { name: "Chen", role: "auditor", removed_at: null },
      ],
    });
    // Names and addresses are only in the part of the audit log that you can erase.
    expect(JSON.stringify(await events("team.member_added"))).not.toMatch(
      /Asha|example\.com/,
    );
  });

  it("lets only the terminal change it", async () => {
    const { browser } = await signedInBrowser(t);
    const admin = await pairPhone(t, undefined, asha);
    for (const it of [browser, admin.browser])
      for (const [path, body] of [
        ["/team", { name: "Mine" }],
        ["/team/members", { name: "Eve", email: "eve@x.com", role: "admin" }],
        [`/team/members/${ben}/role`, { role: "admin" }],
        [`/team/members/${ben}/remove`, {}],
        ["/enrollments", { channel: "phone", member: asha }],
      ] as const)
        expect((await it.fetch("POST", path, body)).status).toBe(403);
    expect(
      (await t.call("POST", "/team", { name: "Mine" })).status, // The gateway's token.
    ).toBe(403);
  });

  it("needs two people for an action, and counts each of them once", async () => {
    const id = await held();
    const phone = await pairPhone(t, undefined, ben);
    const first = await approve(phone, id);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      status: "pending_approval",
      approvals: { needed: 2, by: ["Ben"], you: true },
    });
    expect((await approve(phone, id)).status).toBe(409);
    // The same person with a second phone is still one person.
    expect((await approve(await pairPhone(t, undefined, ben), id)).status).toBe(
      409,
    );
    expect((await t.claim()).actions).toEqual([]);
    expect(await t.get(id)).toMatchObject({
      approvals: { needed: 2, by: ["Ben"], you: false },
    });
    // A member's phone does not take the owner's terminal away.
    expect((await t.approve(id)).body).toMatchObject({ status: "executing" });
    expect((await t.claim()).actions.map((a) => a.id)).toEqual([id]);
    expect((await events("action.approval_added"))[0]).toMatchObject({
      via: "passkey",
      person: ben,
      approvals: 1,
      needed: 2,
    });
  });

  it("does not count people who left, or who may not approve any more", async () => {
    const [left, changed] = [await held(), await held()];
    const phone = await pairPhone(t, undefined, ben);
    const other = await pairPhone(t, undefined, asha);
    expect((await approve(phone, left)).status).toBe(200);
    expect((await approve(other, changed)).status).toBe(200);
    expect((await t.user("POST", `/team/members/${ben}/remove`)).body).toEqual({
      passkeys: 1,
      sessions: 1,
    });
    expect(
      (
        await t.user("POST", `/team/members/${asha}/role`, {
          role: "auditor",
        })
      ).status,
    ).toBe(200);
    for (const id of [left, changed])
      expect((await t.approve(id)).body).toMatchObject({
        status: "pending_approval",
        approvals: { needed: 2, by: ["Owner"] },
      });
    expect((await t.claim()).actions).toEqual([]);
  });

  it("ends an action when one person denies it", async () => {
    const id = await held();
    const { browser } = await signedInBrowser(t, undefined, ben);
    expect((await browser.fetch("POST", `/actions/${id}/deny`)).status).toBe(
      200,
    );
    expect((await t.get(id)).status).toBe("denied");
    expect((await events("action.denied"))[0]).toMatchObject({
      via: "session",
      person: ben,
    });
  });

  it("runs an action once when both approve it at the same time", async () => {
    const id = await held();
    const [a, b] = [
      await pairPhone(t, undefined, asha),
      await pairPhone(t, undefined, ben),
    ];
    const proofs = [
      await a.stepUp("approve", id),
      await b.stepUp("approve", id),
    ];
    const send = (it: Phone, step_up: unknown) => () =>
      it.browser.fetch("POST", `/actions/${id}/approve`, { step_up });
    const replies = await t.contend(id, [
      send(a, proofs[0]),
      send(b, proofs[1]),
    ]);
    expect(replies.map((r) => (r.body as ActionView).status).sort()).toEqual([
      "executing",
      "pending_approval",
    ]);
    expect((await t.claim()).actions).toHaveLength(1);
  });

  it("does not notify people about what they approved already", async () => {
    const id = await held();
    const phone = await pairPhone(t, undefined, ben);
    const waiting = async (it: Phone) =>
      ((await it.request("GET", "/push/waiting")).body as { waiting: number })
        .waiting;
    expect(await waiting(phone)).toBe(1);
    await approve(phone, id);
    expect(await waiting(phone)).toBe(0);
    expect(await waiting(await pairPhone(t, undefined, asha))).toBe(1);
  });

  it("takes a proof only from the person's own phone", async () => {
    const id = await held();
    const phone = await pairPhone(t, undefined, ben);
    const { browser } = await signedInBrowser(t, undefined, asha);
    const path = `/actions/${id}/params`;
    const borrowed = await browser.fetch("GET", path, undefined, {
      headers: { "x-consent-device": phone.device.proofHeader("GET", path) },
    });
    expect(borrowed).toMatchObject({
      status: 403,
      body: { code: "DEVICE_KEY" },
    });
    expect(
      (
        await browser.fetch("POST", `/actions/${id}/approve`, {
          step_up: await phone.stepUp("approve", id),
        })
      ).status,
    ).toBe(403);
    expect((await t.get(id)).status).toBe("pending_approval");
  });

  it("needs as many people for a change of the rules, but never more than there are", async () => {
    await t.rules({ policies: [TWO], limits: [] });
    const revision = await upload([]);
    expect(revision.status).toBe("pending");
    const change = (op: "confirm" | "reject", it: typeof revision) =>
      t
        .reviewed(it)
        .then((body) =>
          t.user("POST", `/policies/revisions/${it.id}/${op}`, body),
        );
    const effective = async () =>
      (
        (await t.user("GET", "/policies/effective")).body as {
          policies: { id: string }[];
        }
      ).policies.map((p) => p.id);
    const waiting = { status: "pending", approvals: { needed: 2 } };
    expect((await change("confirm", revision)).body).toMatchObject(waiting);
    expect((await change("confirm", revision)).status).toBe(409);
    expect((await change("reject", revision)).body).toMatchObject(waiting);
    expect(await effective()).toEqual(["two-people"]);

    const admin = await pairPhone(t, undefined, asha);
    const approver = await pairPhone(t, undefined, ben);
    const confirm = async (it: Phone) =>
      it.browser.fetch("POST", `/policies/revisions/${revision.id}/confirm`, {
        ...(await t.reviewed(revision)),
        step_up: await it.stepUp(
          "confirm_revision",
          revision.id,
          revision.content_hash,
        ),
      });
    expect(await confirm(approver)).toMatchObject({
      status: 403,
      body: { message: ROLE_REFUSED },
    });
    expect((await confirm(admin)).body).toMatchObject({ status: "confirmed" });
    expect(await effective()).toEqual([]);

    // Ten people are asked for, and only the owner is left.
    await t.rules({ policies: [{ ...TWO, people: 10 }], limits: [] });
    await t.user("POST", `/team/members/${asha}/remove`);
    expect((await change("confirm", await upload([]))).body).toMatchObject({
      status: "confirmed",
    });
  });

  it("counts a yes to a change only for the rules that were in force then", async () => {
    await t.rules({ policies: [TWO], limits: [] });
    const phone = await pairPhone(t, undefined, asha);
    const yes = async (it: { id: string; content_hash: string }) =>
      (
        await phone.browser.fetch(
          "POST",
          `/policies/revisions/${it.id}/confirm`,
          {
            ...(await t.reviewed(it)),
            step_up: await phone.stepUp(
              "confirm_revision",
              it.id,
              it.content_hash,
            ),
          },
        )
      ).body;
    const own = async (it: { id: string; content_hash: string }) =>
      t.user(
        "POST",
        `/policies/revisions/${it.id}/confirm`,
        await t.reviewed(it),
      );
    const older = await upload([
      TWO,
      { id: "no-bank", effect: "deny", action: "bank.*", when: [] },
    ]);
    expect(await yes(older)).toMatchObject({ status: "pending" });
    t.clock.advance(5);
    // Then the team agrees on one more rule, which the older change does not have.
    const newer = await upload(
      [TWO, { ...TWO, id: "two-for-payments", action: "stripe.*" }],
      GATEWAY,
    );
    await yes(newer);
    expect((await own(newer)).body).toMatchObject({ status: "confirmed" });
    // Asha never agreed to remove it.
    expect((await own(older)).body).toMatchObject({
      status: "pending",
      approvals: { needed: 2, by: ["Owner"] },
    });
    expect(await yes(older)).toMatchObject({ status: "confirmed" });
  });

  /** Somebody removes this person, and is not done when `during` begins. */
  const whileRemoving = async <T>(id: string, during: () => Promise<T>) => {
    const other = await t.sql.connect();
    try {
      await other.query("begin");
      await other.query("update members set removed_at = now() where id = $1", [
        id,
      ]);
      const doing = during();
      await new Promise((done) => setTimeout(done, 500));
      await other.query("commit");
      return await doing;
    } finally {
      other.release();
    }
  };

  it("reads the role again when it decides, and waits for a change of it", async () => {
    await t.user("POST", "/kill-switch", { on: true });
    const phone = await pairPhone(t, undefined, asha);
    const step_up = await phone.stepUp("kill_switch_off", "kill-switch");
    expect(
      await whileRemoving(asha, () =>
        phone.browser.fetch("POST", "/kill-switch", { on: false, step_up }),
      ),
    ).toMatchObject({ status: 403 });
    expect((await t.user("GET", "/kill-switch")).body).toMatchObject({
      kill_switch: true,
    });
  });

  it("does not count the yes of a person who is just being removed", async () => {
    const id = await held();
    const phone = await pairPhone(t, undefined, ben);
    expect((await approve(phone, id)).status).toBe(200);
    expect((await whileRemoving(ben, () => t.approve(id))).body).toMatchObject({
      status: "pending_approval",
      approvals: { needed: 2, by: ["Owner"] },
    });
  });

  it("leaves no name behind if a person did not finish adding a passkey", async () => {
    const { url } = (await t.user("POST", "/enrollments", { member: ben }))
      .body as { url: string };
    const browser = new Browser(t.base);
    const { handle } = (
      await browser.fetch("POST", "/enrollments/redeem", { code: codeOf(url) })
    ).body as { handle: string };
    const asked = await browser.fetch(
      "GET",
      `/auth/passkey/generate-register-options?context=${handle}`,
    );
    expect(asked.status).toBe(200);
    const rows = async () =>
      (
        await t.sql.query<{ value: string }>(
          "select value from auth_verification",
        )
      ).rows.filter((row) => JSON.stringify(row).includes(ben));
    expect(await rows()).toHaveLength(1);
    await t.user("POST", `/team/members/${ben}/remove`);
    expect(await rows()).toEqual([]);
  });

  it("does not let an upload raise how many people can reject it", async () => {
    await t.rules({ policies: [], limits: [] });
    const forged = await upload([{ ...TWO, people: 10 }]);
    expect(
      (
        await t.user(
          "POST",
          `/policies/revisions/${forged.id}/reject`,
          await t.reviewed(forged),
        )
      ).body,
    ).toMatchObject({ status: "superseded" });
  });

  it("ends everything of a person who leaves", async () => {
    const { browser } = await signedInBrowser(t, undefined, ben);
    const phone = await pairPhone(t, undefined, ben);
    const owner = await signedInBrowser(t);
    const open = (await t.user("POST", "/enrollments", { member: ben }))
      .body as { id: string; url: string };
    expect((await browser.fetch("GET", "/actions")).status).toBe(200);
    expect((await t.user("POST", `/team/members/${ben}/remove`)).body).toEqual({
      passkeys: 2,
      sessions: 2,
    });
    const get = async (it: Browser) =>
      (await it.fetch("GET", "/actions")).status;
    expect(await get(browser)).toBe(401);
    expect(await get(phone.browser)).toBe(401);
    expect(await get(owner.browser)).toBe(200);
    expect((await phone.browser.signIn(phone.authenticator)).status).toBe(401);
    const spent = await browser.fetch("POST", "/enrollments/redeem", {
      code: codeOf(open.url),
    });
    expect(spent.status).toBe(401);
    expect((await t.user("POST", "/enrollments", { member: ben })).status).toBe(
      404,
    );
    // The same address can come back, as a new person.
    expect(await member("Ben", "approver")).not.toBe(ben);
  });

  it("removes one person's passkey and leaves the others signed in", async () => {
    const mine = await signedInBrowser(t);
    const theirs = await pairPhone(t, undefined, ben);
    const list = (await t.user("GET", "/passkeys")).body as {
      id: string;
      person?: string;
    }[];
    expect(list.map((p) => p.person).sort()).toEqual(["Ben", undefined]);
    expect(
      (await t.user("POST", `/passkeys/${theirs.passkeyId}/revoke`)).body,
    ).toMatchObject({ sessions: 1 });
    expect((await mine.browser.fetch("GET", "/actions")).status).toBe(200);
    expect((await theirs.browser.fetch("GET", "/actions")).status).toBe(401);
  });

  it("does not let an auditor pair a phone or change anything", async () => {
    expect(
      (await t.user("POST", "/enrollments", { channel: "phone", member: chen }))
        .status,
    ).toBe(409);
    const { browser } = await signedInBrowser(t, undefined, chen);
    const { id } = await t.propose();
    expect((await browser.fetch("GET", `/actions/${id}`)).status).toBe(200);
    for (const [path, body] of [
      [`/actions/${id}/deny`, {}],
      ["/kill-switch", { on: true }],
    ] as const)
      expect(await browser.fetch("POST", path, body)).toMatchObject({
        status: 403,
        body: { message: ROLE_REFUSED },
      });
  });

  it("lets an approver stop everything, and only an admin start it again", async () => {
    const approver = await pairPhone(t, undefined, ben);
    const admin = await pairPhone(t, undefined, asha);
    expect(
      (await approver.browser.fetch("POST", "/kill-switch", { on: true }))
        .status,
    ).toBe(200);
    const off = async (it: Phone) =>
      it.browser.fetch("POST", "/kill-switch", {
        on: false,
        step_up: await it.stepUp("kill_switch_off", "kill-switch"),
      });
    expect((await off(approver)).status).toBe(403);
    expect((await off(admin)).body).toMatchObject({ kill_switch: false });
  });

  it("erases the name and the address of people who left, and of nobody else", async () => {
    await t.user("POST", `/team/members/${ben}/remove`);
    t.clock.advance(1000);
    const before = new Date(t.clock.now()).toISOString();
    t.clock.advance(1000);
    await t.user("POST", `/team/members/${chen}/remove`);
    expect((await t.user("POST", "/data/erase", { before })).status).toBe(200);
    const { people } = (await t.user("GET", "/team")).body as {
      people: { id: string; name: string; email: string | null }[];
    };
    expect(people.map((it) => [it.id, it.name, it.email])).toEqual([
      ["owner", "Owner", null],
      [asha, "Asha", "asha@example.com"],
      [ben, "Erased", ""],
      [chen, "Chen", "chen@example.com"],
    ]);
    const { rows } = await t.sql.query(
      "select name from auth_user where id = $1",
      [ben],
    );
    expect(rows).toEqual([{ name: "Erased" }]);
  });

  it("erases one person who left, everywhere, and nobody else", async () => {
    const { id } = await t.propose({ params: { to: "dora@example.com" } });
    // Not while they are in the team.
    const erase = (who: string) => t.user("POST", `/team/members/${who}/erase`);
    expect((await erase(ben)).status).toBe(409);
    await t.user("POST", `/team/members/${ben}/remove`);
    await t.user("POST", `/team/members/${chen}/remove`);
    await t.sql.query(
      "update members set sso_issuer = 'https://x', sso_subject = 'y' where id = $1",
      [ben],
    );
    expect((await erase(ben)).status).toBe(200);
    const all = await Promise.all(
      ["members", "auth_user", "audit_details", "audit_events"].map((table) =>
        t.sql.query<Record<string, unknown>>(`select * from ${table}`),
      ),
    );
    const mine = all
      .flatMap((it) => it.rows)
      .filter((row) => JSON.stringify(row).includes(ben));
    expect(mine.length).toBeGreaterThan(3);
    expect(JSON.stringify(mine)).not.toMatch(/Ben|ben@|https:\/\/x/);
    expect(JSON.stringify(all[0]!.rows)).toContain("chen@example.com");
    // The details of the actions, and the log's check, are as before.
    expect((await t.get(id)).params_preview).toMatchObject({
      to: "dora@example.com",
    });
    expect((await t.service["audit"].verify()).first_broken).toBeNull();
    expect((await events("team.member_erased"))[0]).toMatchObject({
      member: ben,
      via: "token",
    });
    expect((await erase(ben)).status).toBe(409);
    expect((await erase("01JMEMBER00000000000000ZZZ")).status).toBe(404);
  });

  it("says whose passkey it is when it is made", async () => {
    const { browser } = await signedInBrowser(t, undefined, asha);
    expect(
      (await browser.fetch("GET", "/auth/get-session")).body,
    ).toMatchObject({ user: { id: asha, name: "Asha" } });
    expect((await events("auth.sign_in"))[0]).toMatchObject({ person: asha });
    expect((await events("auth.passkey.activated"))[0]).toMatchObject({
      member: asha,
      via: "token",
    });
  });
});

describe("the overview", () => {
  interface Overview {
    total: number;
    waiting: number;
    blocked: number;
    asked: { day: string; count: number }[];
    people: { id: string; approved: number; denied: number }[];
  }
  const overview = async () =>
    (await t.user("GET", "/team/overview")).body as Overview;
  const of = (view: Overview, id: string) =>
    view.people.find((p) => p.id === id) ?? { approved: 0, denied: 0 };

  it("counts the last 30 days, and what each person decided", async () => {
    await t.reset();
    await t.user("POST", "/team", { name: "Example" });
    const asha = await member("Asha", "approver");
    const phone = await pairPhone(t, undefined, asha);
    // The audit log keeps what the owner did in the tests before this one.
    const before = of(await overview(), "owner");

    const { id } = await t.propose();
    expect((await approve(phone, id)).status).toBe(200);
    expect((await events("action.executing"))[0]).toMatchObject({
      person: asha,
    });
    const shared = await held();
    expect((await approve(phone, shared)).status).toBe(200);
    expect((await t.approve(shared)).status).toBe(200);
    const { id: no } = await t.propose({ params: { to: "c@example.com" } });
    await phone.browser.fetch("POST", `/actions/${no}/deny`);
    const { id: mine } = await t.propose({ params: { to: "d@example.com" } });
    await t.user("POST", `/actions/${mine}/deny`);
    const old = await t.propose({ params: { to: "e@example.com" } });
    await t.sql.query(
      "update actions set created_at = created_at - interval '40 days' where id = $1",
      [old.id],
    );

    const view = await overview();
    expect(view).toMatchObject({ total: 4, waiting: 1, blocked: 0 });
    expect(of(view, asha)).toMatchObject({ approved: 2, denied: 1 });
    const owner = of(view, "owner");
    expect(owner.approved - before.approved).toBe(1);
    expect(owner.denied - before.denied).toBe(1);
    // One number for each day, also for a quiet one. Days are in UTC.
    expect(view.asked).toHaveLength(30);
    const today = new Date(t.clock.now()).toISOString().slice(0, 10);
    expect(view.asked.at(-1)).toEqual({ day: today, count: 4 });
    expect(view.asked.slice(0, -1).every((d) => d.count === 0)).toBe(true);
    expect(new Set(view.asked.map((d) => d.day)).size).toBe(30);
  });
});
