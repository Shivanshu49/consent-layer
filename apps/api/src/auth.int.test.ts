import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Browser, codeOf, withHost } from "../test/browser.js";
import { type TestApi, startTestApi } from "../test/harness.js";
import { SoftAuthenticator } from "../test/webauthn.js";
import { enroll } from "./enroll.js";
import { ref } from "./enrollments.js";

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
  enroll({ apiUrl: t.base, approverSecret: t.env.approverSecret, reset });

/** A browser with a passkey enrolled through the CLI's link, signed in. */
async function enrolled() {
  const browser = new Browser(t.base);
  const key = new SoftAuthenticator();
  const { url } = await issue();
  expect(url).toMatch(/^http:\/\/localhost:3000\/enroll#[\w-]{43}$/);
  const reply = await browser.register(key, codeOf(url));
  expect(reply.status).toBe(200);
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
/** Sign-ins with a passkey, not the session an enrolment opens. */
const signIns = async () =>
  (await audit("auth.sign_in")).filter((e) => e.payload.via !== "enrollment");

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
      "credential",
      "method",
    ]);
    expect(redeemed?.payload.method).toBe("passkey");
    expect(redeemed?.payload.credential).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(await events())).not.toContain(codeOf(url));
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
    expect((await laptop.signIn(key)).status).toBe(200);
    expect((await laptop.fetch("GET", "/actions")).status).toBe(200);
    expect(await signIns()).toHaveLength(1);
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
    const role = t.runtimeRole;
    await t.sql.query(`revoke insert on auth_session from ${role}`);
    try {
      const failed = await new Browser(t.base).signIn(key);
      expect(failed.status).not.toBe(200);
    } finally {
      await t.sql.query(`grant insert on auth_session to ${role}`);
    }
    expect(await signIns()).toHaveLength(0);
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

  it("a registration that signs in records the sign-in too", async () => {
    await enrolled();
    expect(await audit("auth.sign_in")).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          method: "passkey",
          via: "enrollment",
        }) as unknown,
      }),
    ]);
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
});
