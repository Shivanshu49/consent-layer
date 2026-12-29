import { signServiceToken } from "@consent-layer/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Browser, codeOf, withHost } from "../test/browser.js";
import { type TestApi, startTestApi } from "../test/harness.js";
import { SoftAuthenticator } from "../test/webauthn.js";
import { pairPhone, signedInBrowser } from "../test/enrol.js";
import { confirmPasskey, enroll } from "./enroll.js";
import { formatPasskeys, listPasskeys, revokePasskey } from "./passkeys.js";
import { ref } from "./ref.js";
import { MAX_AUTH_CHALLENGES } from "./auth.js";

let t: TestApi;
/** The audit chain's head when the test began: it is shared by every test file. */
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

const issue = async (reset = false) =>
  enroll({
    apiUrl: t.base,
    approverSecret: t.approverSecret,
    serviceSecret: t.env.serviceSecret,
    reset,
  });

/** A browser with a passkey enrolled through the CLI's link, activated in the terminal, signed in. */
async function enrolled(key = new SoftAuthenticator()) {
  const { browser, url } = await signedInBrowser(t, key);
  expect(url).toMatch(/^http:\/\/localhost:3000\/enroll#[\w-]{43}$/);
  return { browser, key };
}

const passkeys = async () =>
  Number(
    (
      (await t.sql.query("select count(*) from auth_passkey")).rows[0] as {
        count: string;
      }
    ).count,
  );

/** This test's audit events: everything after the mark. */
async function events() {
  const { rows } = await t.sql.query<{
    event_type: string;
    payload: Record<string, unknown>;
  }>(
    "select event_type, payload from audit_events where seq > $1 order by seq",
    [mark],
  );
  return rows;
}
const audit = async (type: string) =>
  (await events()).filter((e) => e.event_type === type);
const signIns = () => audit("auth.sign_in");

describe("enrolment", () => {
  it("a code from the approver key adds a passkey whose session acts as the approver", async () => {
    const { browser } = await enrolled();
    expect([...browser.cookies.keys()]).toContain(
      "__Secure-consent.session_token",
    );
    expect((await browser.fetch("GET", "/actions")).status).toBe(200);
    expect((await browser.fetch("GET", "/kill-switch")).status).toBe(200);
  });

  it("a code adds one passkey, once, within ten minutes", async () => {
    const { url } = await issue();
    const first = new Browser(t.base);
    expect(
      (await first.register(new SoftAuthenticator(), codeOf(url))).status,
    ).toBe(200);
    // The same code again: refused, in a fresh browser and in the signed-in one.
    expect(
      (await new Browser(t.base).register(new SoftAuthenticator(), codeOf(url)))
        .status,
    ).toBe(401);
    expect(
      (await first.register(new SoftAuthenticator(), codeOf(url))).status,
    ).toBe(401);
    const late = await issue();
    t.clock.advance(10 * 60_000 + 1);
    expect(
      (
        await new Browser(t.base).register(
          new SoftAuthenticator(),
          codeOf(late.url),
        )
      ).status,
    ).toBe(401);
    expect(await passkeys()).toBe(1);
  });

  it("a signed-in browser cannot add a passkey without a code", async () => {
    const { browser } = await enrolled();
    const sneaky = await browser.register(new SoftAuthenticator());
    expect(sneaky.status).toBe(401);
    expect(await passkeys()).toBe(1);
  });

  it("garbage, guessed and missing codes are refused", async () => {
    for (const code of ["", "x", "A".repeat(43), "../../etc"]) {
      expect(
        (await new Browser(t.base).register(new SoftAuthenticator(), code))
          .status,
      ).toBe(401);
    }
    expect(
      (await new Browser(t.base).register(new SoftAuthenticator())).status,
    ).not.toBe(200);
    expect(await passkeys()).toBe(0);
  });

  it("records issue and redemption in the audit log, never the code", async () => {
    const { url } = await issue();
    await new Browser(t.base).register(new SoftAuthenticator(), codeOf(url));
    expect(await audit("auth.enrollment.issued")).toHaveLength(1);
    const [redeemed] = await audit("auth.enrollment.redeemed");
    expect(Object.keys(redeemed?.payload ?? {}).sort()).toEqual([
      "aaguid",
      "credential",
      "method",
      "provider",
    ]);
    expect(redeemed?.payload.method).toBe("passkey");
    expect(redeemed?.payload.credential).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(await events())).not.toContain(codeOf(url));
  });
});

describe("a new passkey waits for the terminal (consent:enroll)", () => {
  const ICLOUD = "fbfc3007-154e-4ecc-8c0b-6e020557d7bd";
  const connection = () => ({
    apiUrl: t.base,
    approverSecret: t.approverSecret,
    serviceSecret: t.env.serviceSecret,
  });

  /** The CLI waiting and answering `answer`, while the browser adds `key` with the link. */
  async function terminal(answer: string, key = new SoftAuthenticator()) {
    const { id, url } = await issue();
    const printed: string[] = [];
    const asked: string[] = [];
    const outcome = confirmPasskey({
      ...connection(),
      id,
      pollMs: 20,
      ask: (q) => {
        asked.push(q);
        return Promise.resolve(answer);
      },
      print: (line) => printed.push(line),
    });
    expect((await new Browser(t.base).register(key, codeOf(url))).status).toBe(
      200,
    );
    return { outcome: await outcome, printed, asked, id };
  }

  it("shows what the passkey says it is and activates it only on yes", async () => {
    const key = new SoftAuthenticator();
    key.aaguid = Buffer.from(ICLOUD.replaceAll("-", ""), "hex");
    // Before the terminal answers, the new passkey can do nothing.
    const { id, url } = await issue();
    expect((await new Browser(t.base).register(key, codeOf(url))).status).toBe(
      200,
    );
    expect((await new Browser(t.base).signIn(key)).status).toBe(401);
    const printed: string[] = [];
    const outcome = await confirmPasskey({
      ...connection(),
      id,
      pollMs: 20,
      ask: () => Promise.resolve("y"),
      print: (line) => printed.push(line),
    });
    expect(outcome).toBe("activated");
    expect(printed.join("\n")).toContain(`AAGUID      ${ICLOUD}`);
    expect(printed.join("\n")).toContain("provider    iCloud Keychain");
    expect((await new Browser(t.base).signIn(key)).status).toBe(200);
    expect(await audit("auth.passkey.activated")).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          aaguid: ICLOUD,
          provider: "iCloud Keychain",
          via: "token",
        }) as unknown,
      }),
    ]);
    expect(await audit("auth.enrollment.redeemed")).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({ aaguid: ICLOUD }) as unknown,
      }),
    ]);
  });

  it("waits until the browser adds it; an unknown authenticator needs the word activate, y deletes it", async () => {
    // The soft authenticator reports no AAGUID: unknown.
    for (const answer of ["", "n", "y", "yes"]) {
      const key = new SoftAuthenticator();
      const { outcome, asked, printed } = await terminal(answer, key);
      expect(outcome, answer).toBe("discarded");
      expect(asked).toEqual([
        'Unknown authenticator. Type "activate" to activate it; anything else deletes it: ',
      ]);
      expect(printed.join("\n")).toContain("WARNING: Unknown authenticator");
      expect((await new Browser(t.base).signIn(key)).status).not.toBe(200);
    }
    expect(await passkeys()).toBe(0);
    expect(await audit("auth.passkey.discarded")).toHaveLength(4);
    const key = new SoftAuthenticator();
    expect((await terminal("activate", key)).outcome).toBe("activated");
    expect((await new Browser(t.base).signIn(key)).status).toBe(200);
  });

  it("an inactive passkey cannot confirm a step-up, and is deleted after ten minutes", async () => {
    const phone = await pairPhone(t);
    const second = new SoftAuthenticator();
    const { id, url } = await issue();
    expect((await phone.browser.register(second, codeOf(url))).status).toBe(
      200,
    );
    const begun = await phone.challenge("kill_switch_off", "kill-switch");
    const { allowCredentials } = begun.options as unknown as {
      allowCredentials: { id: string }[];
    };
    expect(allowCredentials.map((c) => c.id)).toEqual([phone.authenticator.id]);
    const proof = phone.answer(
      begun,
      "kill_switch_off",
      "kill-switch",
      undefined,
      {
        authenticator: second,
      },
    );
    expect(
      (
        await phone.browser.fetch("POST", "/kill-switch", {
          on: false,
          step_up: proof,
        })
      ).status,
    ).toBe(403);
    t.clock.advance(10 * 60_000 + 1);
    // Too late to activate, even before the sweep has deleted it.
    expect((await t.user("POST", `/enrollments/${id}/activate`)).status).toBe(
      409,
    );
    expect(await passkeys()).toBe(2);
    await t.sweep();
    expect(await passkeys()).toBe(1);
    expect(await audit("auth.passkey.expired")).toHaveLength(1);
  });

  it("reports the moment before Better Auth stores the passkey as waiting, and a discard as removed", async () => {
    const { id } = await issue();
    // The handle is spent (afterVerification) a moment before the passkey row exists.
    await t.sql.query(
      "update auth_enrollment_codes set consumed_at = now(), credential_id = 'not-stored-yet', activate_by = $2 where id = $1",
      [id, new Date(t.clock.now() + 10 * 60_000)],
    );
    expect((await t.user("GET", `/enrollments/${id}`)).body).toMatchObject({
      status: "waiting",
    });
    await t.sql.query(
      "update auth_enrollment_codes set activate_by = null where id = $1",
      [id],
    );
    expect((await t.user("GET", `/enrollments/${id}`)).body).toEqual({
      status: "removed",
    });
  });

  it("refuses transports that are not WebAuthn's, before the passkey exists", async () => {
    const { id, url } = await issue();
    const hostile = new SoftAuthenticator();
    hostile.transports = [
      "internal\u001b[4A\u001b[2K  provider    iCloud Keychain",
    ];
    const browser = new Browser(t.base);
    const opened = await browser.fetch("POST", "/enrollments/redeem", {
      code: codeOf(url),
    });
    const handle = (opened.body as { handle: string }).handle;
    const refused = await browser.register(hostile, handle, { raw: true });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain(
      "Unknown passkey transports",
    );
    expect(await passkeys()).toBe(0);
    // The handle is not spent: the same page can try again with a real answer.
    const fine = new SoftAuthenticator();
    fine.transports = ["usb", "nfc"];
    expect((await browser.register(fine, handle, { raw: true })).status).toBe(
      200,
    );
    const status = (await t.user("GET", `/enrollments/${id}`)).body as {
      passkey: { transports: string[] };
    };
    expect(status.passkey.transports).toEqual(["usb", "nfc"]);
  });

  it("a credential id that is not new adds nothing, and the terminal never calls it activated", async () => {
    // Its id is public: excludeCredentials in the register options lists it.
    const reuse = async (credentialId: SoftAuthenticator["credentialId"]) => {
      const { id, url } = await issue();
      const copy = new SoftAuthenticator();
      copy.credentialId = credentialId;
      const reply = await new Browser(t.base).register(copy, codeOf(url));
      expect(reply.status).toBe(401);
      expect(JSON.stringify(reply.body)).toContain("invalid, used or expired");
      const status = (await t.user("GET", `/enrollments/${id}`)).body as {
        status: string;
      };
      expect(status.status).toBe("waiting");
    };
    // An active passkey this API enrolled: another enrolment already claims its id.
    const { key } = await enrolled();
    await reuse(key.credentialId);
    // One no enrolment claims (enrolled before 0007): it already exists as a passkey.
    await t.sql.query("update auth_enrollment_codes set credential_id = null");
    await reuse(key.credentialId);
    expect(await passkeys()).toBe(1);
    // One an earlier enrolment added and then discarded: still claimed by that enrolment.
    const first = await issue();
    const fresh = new SoftAuthenticator();
    expect(
      (await new Browser(t.base).register(fresh, codeOf(first.url))).status,
    ).toBe(200);
    expect(
      (await t.user("POST", `/enrollments/${first.id}/discard`)).status,
    ).toBe(200);
    await reuse(fresh.credentialId);
    expect(await passkeys()).toBe(1);
  });

  it("the sweep removes an inactive passkey no enrolment is waiting for", async () => {
    const { url } = await issue();
    await new Browser(t.base).register(new SoftAuthenticator(), codeOf(url));
    // As if added before activation existed: no enrolment row points at it.
    await t.sql.query(
      "update auth_enrollment_codes set credential_id = null, activate_by = null",
    );
    await t.sweep();
    expect(await passkeys()).toBe(0);
  });

  it("only the approver key sees or answers an enrolment, never a session", async () => {
    const { browser, enrollment } = await signedInBrowser(t);
    for (const [method, path] of [
      ["GET", `/enrollments/${enrollment}`],
      ["POST", `/enrollments/${enrollment}/activate`],
      ["POST", `/enrollments/${enrollment}/discard`],
      ["GET", "/passkeys"],
      ["POST", "/passkeys/x/revoke"],
    ] as const)
      expect((await browser.fetch(method, path)).status, path).toBe(403);
  });

  it("consent:passkeys lists every passkey and revokes one, ending every session", async () => {
    const { browser } = await enrolled();
    const { url } = await issue();
    await new Browser(t.base).register(new SoftAuthenticator(), codeOf(url));
    const listed = await listPasskeys(connection());
    expect(listed.map((p) => Boolean(p.activated_at)).sort()).toEqual([
      false,
      true,
    ]);
    expect(formatPasskeys(listed).join("\n")).toMatch(/WAITING/);
    const active = listed.find((p) => p.activated_at);
    const revoked = await revokePasskey(connection(), active?.id ?? "");
    expect(revoked.sessions).toBe(1);
    expect((await browser.fetch("GET", "/actions")).status).toBe(401);
    expect(await audit("auth.passkey.revoked")).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          sessions: 1,
          via: "token",
        }) as unknown,
      }),
    ]);
  });
});

describe("enrolment codes never reach Better Auth", () => {
  it("the code is traded once for a handle; the ceremony carries only the handle", async () => {
    const { url } = await issue();
    const code = codeOf(url);
    // The code itself as the ceremony's context: refused.
    expect(
      (
        await new Browser(t.base).register(new SoftAuthenticator(), code, {
          raw: true,
        })
      ).status,
    ).toBe(401);
    const browser = new Browser(t.base);
    const opened = await browser.fetch("POST", "/enrollments/redeem", {
      code,
    });
    expect(opened.status).toBe(200);
    const { handle } = opened.body as { handle: string };
    expect(handle).toMatch(/^[\w-]{43}$/);
    expect(
      (await browser.fetch("POST", "/enrollments/redeem", { code })).status,
    ).toBe(401);
    await browser.fetch(
      "GET",
      `/auth/passkey/generate-register-options?context=${handle}`,
    );
    const { rows } = await t.sql.query<{ value: string }>(
      "select value from auth_verification",
    );
    expect(rows.map((r) => r.value).join()).toContain(handle);
    expect(rows.map((r) => r.value).join()).not.toContain(code);
    expect(
      (
        await new Browser(t.base).register(new SoftAuthenticator(), handle, {
          raw: true,
        })
      ).status,
    ).toBe(200);
    expect(JSON.stringify(await events())).not.toContain(handle);
    expect(await audit("auth.enrollment.opened")).toHaveLength(1);
  });

  it("a handle works for five minutes", async () => {
    const { url } = await issue();
    const opened = await new Browser(t.base).fetch(
      "POST",
      "/enrollments/redeem",
      { code: codeOf(url) },
    );
    const { handle } = opened.body as { handle: string };
    t.clock.advance(5 * 60_000 + 1);
    expect(
      (
        await new Browser(t.base).register(new SoftAuthenticator(), handle, {
          raw: true,
        })
      ).status,
    ).toBe(401);
    expect(await passkeys()).toBe(0);
  });
});

describe("what a browser session may do", () => {
  it("never issue enrolment codes or reset", async () => {
    const { browser } = await enrolled();
    for (const path of ["/enrollments", "/enrollments/reset"]) {
      const reply = await browser.fetch("POST", path);
      expect(reply.status).toBe(403);
      expect(reply.body).toMatchObject({
        message: "A browser session cannot do this",
      });
    }
  });

  it("never act as the gateway", async () => {
    const { browser } = await enrolled();
    for (const path of ["/actions", "/executions/claim", "/policies/revisions"])
      expect((await browser.fetch("POST", path, {})).status).toBe(403);
  });

  it("change nothing without the CSRF header and the app's own origin", async () => {
    const { browser } = await enrolled();
    const body = { on: true };
    expect(
      (await browser.fetch("POST", "/kill-switch", body, { csrf: false }))
        .status,
    ).toBe(403);
    for (const origin of ["http://evil.com", "null"])
      expect(
        (
          await browser.fetch("POST", "/kill-switch", body, {
            headers: { origin },
          })
        ).status,
      ).toBe(403);
    expect(
      (
        await browser.fetch("POST", "/kill-switch", body, {
          headers: { "sec-fetch-site": "cross-site" },
        })
      ).status,
    ).toBe(403);
    expect((await t.user("GET", "/kill-switch")).body).toEqual({
      kill_switch: false,
    });
    expect((await browser.fetch("POST", "/kill-switch", body)).status).toBe(
      200,
    );
  });

  it("an invalid Bearer token never falls back to the cookie", async () => {
    const { browser } = await enrolled();
    const reply = await browser.fetch("GET", "/actions", undefined, {
      headers: { authorization: "Bearer junk" },
    });
    expect(reply.status).toBe(401);
  });
});

describe("signing in and out", () => {
  it("the passkey signs in a new browser; sign-out ends that session", async () => {
    const { key } = await enrolled();
    const laptop = new Browser(t.base);
    expect((await laptop.fetch("GET", "/actions")).status).toBe(401);
    const before = (await signIns()).length;
    expect((await laptop.signIn(key)).status).toBe(200);
    expect((await laptop.fetch("GET", "/actions")).status).toBe(200);
    expect(await signIns()).toHaveLength(before + 1);
    const cookie = laptop.cookies.get("__Secure-consent.session_token");
    expect((await laptop.fetch("POST", "/auth/sign-out", {})).status).toBe(200);
    laptop.cookies.set("__Secure-consent.session_token", cookie ?? "");
    expect((await laptop.fetch("GET", "/actions")).status).toBe(401);
    expect(await audit("auth.sign_out")).toHaveLength(1);
  });

  it("signing out without a session records nothing (no audit flood)", async () => {
    const stranger = new Browser(t.base);
    for (let i = 0; i < 3; i++)
      await stranger.fetch("POST", "/auth/sign-out", {});
    expect(await audit("auth.sign_out")).toHaveLength(0);
  });

  it("sign-in is recorded only once its session exists", async () => {
    const { key } = await enrolled();
    const before = (await signIns()).length;
    const role = t.runtimeRole;
    await t.sql.query(`revoke insert on auth_session from ${role}`);
    try {
      const failed = await new Browser(t.base).signIn(key);
      expect(failed.status).not.toBe(200);
    } finally {
      await t.sql.query(`grant insert on auth_session to ${role}`);
    }
    expect(await signIns()).toHaveLength(before);
  });

  it("no session survives a sign-in whose audit record failed", async () => {
    const { key } = await enrolled();
    const role = t.runtimeRole;
    const laptop = new Browser(t.base);
    await t.sql.query(`revoke insert on audit_events from ${role}`);
    try {
      expect((await laptop.signIn(key)).status).not.toBe(200);
    } finally {
      await t.sql.query(`grant insert on audit_events to ${role}`);
    }
    expect((await laptop.fetch("GET", "/actions")).status).toBe(401);
    const { rows } = await t.sql.query<{ n: string }>(
      "select count(*) as n from auth_session",
    );
    // Only the enrolling browser's session.
    expect(Number(rows[0]?.n)).toBe(1);
  });

  it("sessions end a week after sign-in, however much they are used (no sliding expiry)", async () => {
    const { browser } = await enrolled();
    // As if signed in two days ago: Better Auth would extend it on the next use if it could.
    await t.sql.query(
      "update auth_session set expires_at = now() + interval '5 days', updated_at = now() - interval '2 days'",
    );
    const before = await t.sql.query<{ expires_at: Date }>(
      "select expires_at from auth_session",
    );
    expect((await browser.fetch("GET", "/auth/get-session")).status).toBe(200);
    expect((await browser.fetch("GET", "/actions")).status).toBe(200);
    const after = await t.sql.query<{ expires_at: Date }>(
      "select expires_at from auth_session",
    );
    expect(after.rows).toEqual(before.rows);
  });

  it("a registration opens no session: the new passkey is not active yet", async () => {
    const { url } = await issue();
    const browser = new Browser(t.base);
    const reply = await browser.register(new SoftAuthenticator(), codeOf(url), {
      createSession: true,
    });
    expect(reply.status).toBe(400);
    expect([...browser.cookies.keys()]).not.toContain(
      "__Secure-consent.session_token",
    );
    expect(await passkeys()).toBe(0);
  });

  it("sign-out still works when its audit record cannot be written", async () => {
    const { browser } = await enrolled();
    const role = t.runtimeRole;
    await t.sql.query(`revoke insert on audit_events from ${role}`);
    try {
      expect((await browser.fetch("POST", "/auth/sign-out", {})).status).toBe(
        200,
      );
    } finally {
      await t.sql.query(`grant insert on audit_events to ${role}`);
    }
    const { rows } = await t.sql.query("select id from auth_session");
    expect(rows).toEqual([]);
  });

  it("session cookies are host-only: no Domain, Path=/, HttpOnly, Secure, SameSite=Lax", async () => {
    const { browser, key } = await enrolled();
    const lines = [...browser.setCookies];
    const laptop = new Browser(t.base);
    await laptop.signIn(key);
    lines.push(...laptop.setCookies);
    await laptop.fetch("POST", "/auth/sign-out", {});
    lines.push(...laptop.setCookies);
    const session = lines.filter((l) =>
      l.startsWith("__Secure-consent.session_token="),
    );
    expect(session.length).toBeGreaterThanOrEqual(3);
    for (const line of lines) {
      expect(line).not.toMatch(/;\s*domain=/i);
      expect(line).toMatch(/;\s*path=\/(;|$)/i);
      expect(line).toMatch(/;\s*httponly/i);
      expect(line).toMatch(/;\s*secure/i);
      expect(line).toMatch(/;\s*samesite=lax/i);
    }
  });

  it("an unknown passkey cannot sign in", async () => {
    await enrolled();
    expect(
      (await new Browser(t.base).signIn(new SoftAuthenticator())).status,
    ).not.toBe(200);
  });

  it("a passkey that skips user verification cannot sign in", async () => {
    const { url } = await issue();
    const noUv = new SoftAuthenticator("localhost", false);
    expect(
      (await new Browser(t.base).register(noUv, codeOf(url))).status,
    ).not.toBe(200);
  });

  it("reset ends every session and removes every passkey at once", async () => {
    const { browser, key } = await enrolled();
    const removed = await issue(true);
    expect(removed.removed).toEqual({ sessions: 1, passkeys: 1 });
    expect((await browser.fetch("GET", "/actions")).status).toBe(401);
    expect((await new Browser(t.base).signIn(key)).status).not.toBe(200);
    expect(await audit("auth.reset")).toHaveLength(1);
  });

  // Re-review of M5: 21 of 25 sign-ins that overlapped a reset kept their session.
  it("a passkey that goes while somebody signs in leaves no session", async () => {
    const remove = async () => {
      const [passkey] = await listPasskeys({
        apiUrl: t.base,
        approverSecret: t.approverSecret,
        serviceSecret: t.env.serviceSecret,
      });
      return t.user("POST", `/passkeys/${passkey!.id}/revoke`);
    };
    for (const end of [() => t.user("POST", "/enrollments/reset"), remove]) {
      for (let i = 0; i < 10; i += 1) {
        const { key } = await enrolled();
        const signed = new Browser(t.base).signIn(key);
        await new Promise((done) => setTimeout(done, i * 3));
        expect((await end()).status).toBe(200);
        await signed;
        const { rowCount } = await t.sql.query("select 1 from auth_session");
        expect(rowCount).toBe(0);
        await t.reset();
      }
    }
  });
});

describe("failed sign-ins (no lock-out)", () => {
  it("a flood of junk sign-ins from anywhere local cannot lock the user out", async () => {
    const { key } = await enrolled();
    const flood = new Browser(t.base);
    for (let i = 0; i < 40; i++) {
      const status = (
        await flood.fetch("POST", "/auth/passkey/verify-authentication", {
          response: { id: `junk-${i}` },
        })
      ).status;
      expect(status).not.toBe(200);
      expect(status).not.toBe(429);
    }
    for (let i = 0; i < 25; i++)
      expect((await flood.signIn(new SoftAuthenticator())).status).not.toBe(
        429,
      );
    expect((await new Browser(t.base).signIn(key)).status).toBe(200);
  });

  it("failures with a real passkey's id are counted and summarised once a minute; a correct sign-in still works", async () => {
    const { key } = await enrolled();
    const forger = new SoftAuthenticator();
    forger.credentialId = key.credentialId;
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++)
      statuses.push((await new Browser(t.base).signIn(forger)).status);
    expect(statuses.every((s) => s === 400 || s === 401)).toBe(true);
    expect((await new Browser(t.base).signIn(key)).status).toBe(200);
    t.clock.advance(60_000);
    await t.sweep();
    const mine = (await audit("auth.sign_in.failures")).filter(
      (e) => e.payload.credential === ref(key.id),
    );
    expect(mine).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          method: "passkey",
          count: 12,
        }) as unknown,
      }),
    ]);
  });

  it("never reads X-Forwarded-For (anyone local could forge it)", async () => {
    const { key } = await enrolled();
    const browser = new Browser(t.base);
    const options = await browser.fetch(
      "GET",
      "/auth/passkey/generate-authenticate-options",
    );
    const reply = await browser.fetch(
      "POST",
      "/auth/passkey/verify-authentication",
      {
        response: key.assert(
          options.body as Parameters<SoftAuthenticator["assert"]>[0],
          browser.origin,
        ),
      },
      { headers: { "x-forwarded-for": "203.0.113.9" } },
    );
    expect(reply.status).toBe(200);
    const { rows } = await t.sql.query<{ ip_address: string | null }>(
      "select ip_address from auth_session",
    );
    expect(rows.map((r) => r.ip_address)).not.toContain("203.0.113.9");
  });
});

describe("the approvals app's forwarder", () => {
  it("signs in through a verified forwarder; a bad token is 401, a forwarded foreign host 421", async () => {
    const { key } = await enrolled();
    const browser = new Browser(t.base);
    const forwarded = (host = "localhost:3000") => ({
      headers: {
        "x-consent-forwarder": signServiceToken(
          t.env.forwarderSecret,
          "forwarder",
        ),
        "x-forwarded-host": host,
      },
    });
    const options = await browser.fetch(
      "GET",
      "/auth/passkey/generate-authenticate-options",
      undefined,
      forwarded(),
    );
    expect(options.status).toBe(200);
    const reply = await browser.fetch(
      "POST",
      "/auth/passkey/verify-authentication",
      {
        response: key.assert(
          options.body as Parameters<SoftAuthenticator["assert"]>[0],
          browser.origin,
        ),
      },
      forwarded(),
    );
    expect(reply.status).toBe(200);
    expect((await browser.fetch("GET", "/kill-switch")).status).toBe(200);
    const junk = await browser.fetch("GET", "/kill-switch", undefined, {
      headers: { "x-consent-forwarder": "junk" },
    });
    expect(junk.status).toBe(401);
    expect(junk.body).toEqual({ message: "Invalid forwarder token" });
    expect(
      (
        await browser.fetch(
          "GET",
          "/kill-switch",
          undefined,
          forwarded("evil.com"),
        )
      ).status,
    ).toBe(421);
  });
});

describe("starting a sign-in (no session needed, so it is bounded)", () => {
  const OPTIONS = "/auth/passkey/generate-authenticate-options";
  const challenges = async () =>
    Number(
      (
        await t.sql.query<{ n: string }>(
          "select count(*) as n from auth_verification",
        )
      ).rows[0]?.n,
    );

  it("only the app's own page (or a client naming its origin) may ask: other web pages get 403 and write nothing", async () => {
    const raw = (headers: Record<string, string>) =>
      fetch(`${t.base}${OPTIONS}`, { headers }).then((r) => r.status);
    // An <img> or fetch from another site, a request that says nothing, another origin.
    expect(await raw({})).toBe(403);
    expect(await raw({ "sec-fetch-site": "cross-site" })).toBe(403);
    expect(await raw({ "sec-fetch-site": "same-site" })).toBe(403);
    expect(await raw({ origin: "http://evil.com" })).toBe(403);
    expect(
      await raw({
        "sec-fetch-site": "cross-site",
        origin: "http://localhost:3000",
      }),
    ).toBe(403);
    expect(await challenges()).toBe(0);
    // The app's page (a browser), and a script that names the app's origin.
    expect(await raw({ "sec-fetch-site": "same-origin" })).toBe(200);
    expect(await raw({ origin: "http://localhost:3000" })).toBe(200);
    expect(await challenges()).toBe(2);
  });

  it("the minute sweep leaves a sign-in alone that has just begun", async () => {
    const { key } = await enrolled();
    // The API's test clock is ahead, as after some tests. Better Auth has only the real one.
    t.clock.advance(10 * 60_000);
    const browser = new Browser(t.base);
    const options = await browser.fetch("GET", OPTIONS);
    await t.sweep();
    const reply = await browser.fetch(
      "POST",
      "/auth/passkey/verify-authentication",
      {
        response: key.assert(
          options.body as Parameters<SoftAuthenticator["assert"]>[0],
          browser.origin,
        ),
      },
    );
    expect(reply.status).toBe(200);
  });

  it(`keeps at most ${MAX_AUTH_CHALLENGES} challenges: a flood drops the oldest, and the user can still sign in`, async () => {
    const { key } = await enrolled();
    const early = new Browser(t.base);
    const started = await early.fetch("GET", OPTIONS);
    expect(started.status).toBe(200);
    for (let i = 0; i < MAX_AUTH_CHALLENGES + 20; i++)
      expect((await new Browser(t.base).fetch("GET", OPTIONS)).status).toBe(
        200,
      );
    expect(await challenges()).toBe(MAX_AUTH_CHALLENGES);
    // The ceremony started before the flood was the oldest: its challenge is gone.
    const late = await early.fetch(
      "POST",
      "/auth/passkey/verify-authentication",
      {
        response: key.assert(
          started.body as Parameters<SoftAuthenticator["assert"]>[0],
          early.origin,
        ),
      },
    );
    expect(late.status).not.toBe(200);
    // A new one works.
    expect((await new Browser(t.base).signIn(key)).status).toBe(200);
    expect(await challenges()).toBeLessThanOrEqual(MAX_AUTH_CHALLENGES);
  });
});

describe("the HTTP surface", () => {
  it("serves only loopback names and the app's hostname (DNS rebinding)", async () => {
    expect(await withHost(t.base, "/health", "evil.com")).toBe(421);
    expect(await withHost(t.base, "/health", "localhost.evil.com:3001")).toBe(
      421,
    );
    expect(await withHost(t.base, "/health", "localhost:3001")).toBe(200);
  });

  it("only the Better Auth endpoints the app uses exist", async () => {
    const browser = new Browser(t.base);
    for (const path of [
      "/auth/passkey/delete-passkey",
      "/auth/passkey/update-passkey",
      "/auth/sign-up/email",
      "/auth/sign-in/email",
      "/auth/update-user",
      "/auth/delete-user",
    ])
      expect((await browser.fetch("POST", path, {})).status).toBe(404);
  });

  it("asks nothing to be cached", async () => {
    const res = await fetch(`${t.base}/health`);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("sweeps expired sessions and old unconsumed enrolment codes while keeping credential history", async () => {
    await enrolled();
    const unused = await issue();
    expect(
      Number(
        (
          await t.sql.query<{ n: string }>(
            "select count(*) as n from auth_session",
          )
        ).rows[0]?.n,
      ),
    ).toBeGreaterThanOrEqual(1);
    t.clock.advance(8 * 24 * 60 * 60_000);
    await t.sweep();
    expect(
      Number(
        (
          await t.sql.query<{ n: string }>(
            "select count(*) as n from auth_session",
          )
        ).rows[0]?.n,
      ),
    ).toBe(0);
    const { rows } = await t.sql.query<{
      id: string | null;
      credential_id: string | null;
    }>("select id, credential_id from auth_enrollment_codes");
    expect(rows.some((r) => r.id === unused.id)).toBe(false);
    expect(rows.some((r) => r.credential_id !== null)).toBe(true);
  });
});
