import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Browser } from "../test/browser.js";
import { signedInBrowser } from "../test/enrol.js";
import { SEND, type TestApi, startTestApi } from "../test/harness.js";
import { setPassword } from "./enroll.js";
import { listPasskeys, revokePasskey } from "./passkeys.js";
import { WRONG_CODES } from "./password.js";
import { fromBase32, totp } from "./totp.js";

let t: TestApi;
let mark = 0;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.reset();
  // The failures of the test before get their line now.
  t.clock.advance(60_000);
  await t.sweep();
  const { rows } = await t.sql.query<{ seq: string }>(
    "select coalesce(max(seq), 0) as seq from audit_events",
  );
  mark = Number(rows[0]?.seq ?? 0);
});

const connection = () => ({
  apiUrl: t.base,
  approverSecret: t.approverSecret,
  serviceSecret: t.env.serviceSecret,
});
const events = async () =>
  (
    await t.sql.query<{ event_type: string; payload: unknown }>(
      "select event_type, payload from audit_events where seq > $1 order by seq",
      [mark],
    )
  ).rows;

/** Runs the terminal's command; `answers` are typed one by one ("right" is the app's code). */
async function command(...answers: string[]) {
  const lines: string[] = [];
  const secretOf = () => /app: ([A-Z2-7]{32})$/m.exec(lines.join("\n"))?.[1];
  const code = () =>
    totp(fromBase32(secretOf() ?? ""), Math.floor(t.clock.now() / 30_000));
  const set = await setPassword({
    ...connection(),
    ask: () => {
      const answer = answers.shift() ?? "right";
      return Promise.resolve(answer === "right" ? code() : answer);
    },
    print: (line) => lines.push(line),
    interactive: true,
    now: t.clock.now,
  });
  const password = /^ {2}([A-Z2-7]{26})$/m.exec(lines.join("\n"))?.[1] ?? "";
  const browser = new Browser(t.base);
  const signIn = (typed = password, digits = code(), from = browser) =>
    from.fetch("POST", "/auth/password/sign-in", {
      password: typed,
      code: digits,
    });
  /** The next code: each works once, and the command used up the first. */
  const next = () => t.clock.advance(30_000);
  return {
    set,
    lines,
    password,
    secret: secretOf() ?? "",
    signIn,
    next,
    code,
    browser,
  };
}

describe("sign-in with a password and a code", () => {
  it("opens a session that shows and stops, and approves nothing", async () => {
    const { set, password, secret, signIn, next, browser } = await command();
    expect(set).toBe(true);
    next();
    expect(await signIn()).toEqual({ status: 200, body: { ok: true } });
    expect(browser.setCookies.join()).toMatch(/HttpOnly.*SameSite/i);

    const held = await t.propose({ manifest: SEND });
    expect((await browser.fetch("GET", "/actions")).status).toBe(200);
    for (const [path, body] of [
      [`/actions/${held.id}/approve`, {}],
      ["/step-up", { op: "approve", target: held.id }],
      ["/kill-switch", { on: false }],
      ["/password", {}],
      ["/enrollments", {}],
    ] as const)
      expect(
        (await browser.fetch("POST", path, body)).status,
        path,
      ).toBeGreaterThanOrEqual(400);
    expect((await t.get(held.id)).status).toBe("pending_approval");
    expect(
      (await browser.fetch("POST", `/actions/${held.id}/deny`)).status,
    ).toBe(200);

    expect(await events()).toEqual(
      expect.arrayContaining([
        {
          event_type: "auth.password.set",
          payload: { via: "token", sessions: 0 },
        },
        { event_type: "auth.sign_in", payload: { method: "password" } },
      ]),
    );
    // Neither secret is anywhere in the database as it is.
    const { rows } = await t.sql.query<{ row: string }>(
      "select auth_password::text as row from auth_password union all select payload::text from audit_events",
    );
    const stored = rows.map(({ row }) => row).join("\n");
    expect(stored).not.toContain(password);
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain(fromBase32(secret).toString("hex"));
  });

  it("takes each code once, also not the one that the terminal used", async () => {
    const { signIn, next, code } = await command();
    expect((await signIn()).status).toBe(401);
    const old = code();
    next();
    expect((await signIn()).status).toBe(200);
    expect((await signIn()).status).toBe(401);
    expect((await signIn(undefined, old)).status).toBe(401);
    next();
    const two = await Promise.all([signIn(), signIn(), signIn()]);
    expect(two.map((r) => r.status).sort()).toEqual([200, 401, 401]);
  });

  it("stops the password after too many wrong codes, and never for a wrong password", async () => {
    const { signIn, next, browser } = await command();
    next();
    for (let i = 0; i < WRONG_CODES + 5; i += 1)
      expect((await signIn("A".repeat(26))).status).toBe(401);
    for (let i = 1; i < WRONG_CODES; i += 1)
      expect((await signIn(undefined, "nope")).status).toBe(401);
    expect((await signIn()).status, "a right one starts over").toBe(200);
    next();
    for (let i = 0; i < WRONG_CODES; i += 1) {
      const { status, body } = await signIn(undefined, "000000x");
      expect(status).toBe(401);
      expect(JSON.stringify(body)).toContain("enroll --password");
    }
    expect((await signIn()).status).toBe(401);
    expect(await events()).toContainEqual({
      event_type: "auth.password.removed",
      payload: { reason: "wrong_codes", sessions: 1 },
    });
    // Somebody else knows the password: whoever got in with it is out.
    expect((await browser.fetch("GET", "/actions")).status).toBe(401);
  });

  it("writes one line a minute about failures, and none without a password", async () => {
    const nobody = new Browser(t.base);
    const body = { password: "x", code: "123456" };
    await nobody.fetch("POST", "/auth/password/sign-in", body);
    await t.sweep();
    expect(await events()).toEqual([]);
    const { signIn } = await command();
    for (let i = 0; i < 3; i += 1) await signIn("wrong");
    t.clock.advance(60_000);
    await t.sweep();
    expect((await events()).at(-1)).toMatchObject({
      event_type: "auth.sign_in.failures",
      payload: { method: "password", count: 3 },
    });
  });

  it("answers only the app's own page", async () => {
    const { signIn, next } = await command();
    next();
    const page = new Browser(t.base, "https://evil.example", "cross-site");
    expect((await signIn(undefined, undefined, page)).status).toBe(403);
    const script = new Browser(t.base, "https://evil.example", null);
    expect((await signIn(undefined, undefined, script)).status).toBe(403);
    expect((await signIn()).status).toBe(200);
  });

  it("goes with `passkeys remove password`, which ends every session", async () => {
    const { signIn, next, browser } = await command();
    next();
    await signIn();
    const { browser: other } = await signedInBrowser(t);
    const listed = await listPasskeys(connection());
    expect(listed.map((p) => [p.id === "password", p.provider])).toContainEqual(
      [true, "password and code"],
    );
    expect(await revokePasskey(connection(), "password")).toMatchObject({
      passkey: { id: "password" },
      sessions: 2,
    });
    expect((await browser.fetch("GET", "/actions")).status).toBe(401);
    expect((await other.fetch("GET", "/actions")).status).toBe(401);
    next();
    expect((await signIn()).status).toBe(401);
    await expect(revokePasskey(connection(), "password")).rejects.toThrow(
      "No password",
    );
  });

  // Review of M5: a sign-in that was half done left a session that nobody had asked for.
  it("leaves no session if the password goes while somebody signs in", async () => {
    for (const end of [
      () => t.user("POST", "/enrollments/reset"),
      () => t.user("POST", "/passkeys/password/revoke"),
      () => command(),
    ]) {
      for (let i = 0; i < 8; i += 1) {
        const { signIn, next } = await command();
        next();
        const signed = signIn();
        await new Promise((done) => setTimeout(done, i * 4));
        await end();
        const { status } = await signed;
        expect([200, 401]).toContain(status);
        const { rowCount } = await t.sql.query("select 1 from auth_session");
        expect(rowCount).toBe(0);
        await t.reset();
      }
    }
  });

  it("goes with `enroll --reset`", async () => {
    const { signIn, next } = await command();
    next();
    expect((await t.user("POST", "/enrollments/reset")).status).toBe(200);
    expect((await signIn()).status).toBe(401);
  });

  it("is replaced by the next one", async () => {
    const first = await command();
    first.next();
    expect((await first.signIn()).status).toBe(200);
    const second = await command();
    expect((await first.browser.fetch("GET", "/actions")).status).toBe(401);
    second.next();
    expect((await first.signIn()).status).toBe(401);
    expect((await second.signIn()).status).toBe(200);
  });

  it("sends nothing after three wrong codes in the terminal", async () => {
    const { set, lines } = await command("000000", "", "12 34 56");
    expect(set).toBe(false);
    expect(lines.at(-1)).toContain("Nothing was sent");
    expect((await t.sql.query("select from auth_password")).rowCount).toBe(0);
    // The API looks at the code too.
    expect(
      (
        await t.user("POST", "/password", {
          password_sha256: "a".repeat(64),
          totp_secret: "A".repeat(32),
          code: "000000",
        })
      ).status,
    ).toBe(400);
  });
});
