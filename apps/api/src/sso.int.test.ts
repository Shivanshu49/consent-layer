import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { Browser } from "../test/browser.js";
import { fakeIdp } from "../test/fake-idp.js";
import { type TestApi, WEB_ORIGIN, startTestApi } from "../test/harness.js";

// Sign-in with a provider that can lie (test/fake-idp.ts). sso.dex.int.test.ts has a real one.

let t: TestApi;
let idp: Awaited<ReturnType<typeof fakeIdp>>;
beforeAll(async () => {
  idp = await fakeIdp();
  t = await startTestApi({
    env: { sso: idp.config },
    ssoOptions: { insecure: true },
  });
});
afterAll(async () => {
  await t.close();
  await idp.close();
});

const ASHA = { sub: "a-1", email: "asha@example.com", email_verified: true };
let asha: string;
/** The audit log is never emptied: the events of this test come after it. */
let from: number;
const mark = async () => {
  const { rows } = await t.sql.query<{ seq: string }>(
    "select max(seq) as seq from audit_events",
  );
  from = Number(rows[0]!.seq);
};
const add = async (name: string, role: string) =>
  (
    (
      await t.user("POST", "/team/members", {
        name,
        email: `${name.toLowerCase()}@example.com`,
        role,
      })
    ).body as { id: string }
  ).id;
beforeEach(async () => {
  await t.reset();
  await t.user("POST", "/team", { name: "Example" });
  asha = await add("Asha", "approver");
  idp.state.person = ASHA;
  await mark();
});
afterEach(() => {
  idp.state.twist = {};
  idp.state.forge = undefined;
  idp.state.down = false;
});

const HOME = `${WEB_ORIGIN}/`;
const FAILED = `${WEB_ORIGIN}/sign-in?sso=failed`;
const UNKNOWN = `${WEB_ORIGIN}/sign-in?sso=unknown`;

/** The address of the provider's page, as the button gets it. */
const begin = async (browser: Browser) => {
  const { status, body } = await browser.fetch("POST", "/auth/sso/start", {});
  expect(status, JSON.stringify(body)).toBe(200);
  return (body as { url: string }).url;
};
/** The provider sends the browser back: a navigation from another site. */
const back = async (browser: Browser, url: string) => {
  const { pathname, search } = new URL(url);
  expect(pathname).toBe("/api/auth/sso/callback");
  const { status } = await browser.fetch(
    "GET",
    `${pathname.slice(4)}${search}`,
    undefined,
    { headers: { "sec-fetch-site": "cross-site" } },
  );
  return status === 302 ? browser.location : status;
};
const signIn = async (browser = new Browser(t.base)) => ({
  browser,
  to: await back(browser, idp.authorize(await begin(browser))),
});
const sees = async (browser: Browser) =>
  (await browser.fetch("GET", "/actions")).status;
const events = async (type: string) =>
  (
    await t.sql.query<{ payload: Record<string, unknown> }>(
      "select payload from audit_events where event_type = $1 and seq > $2 order by seq",
      [type, from],
    )
  ).rows.map((r) => r.payload);

describe("sign-in with your provider", () => {
  it("opens a session of the person who has the address, and records it", async () => {
    const { browser, to } = await signIn();
    expect(to).toBe(HOME);
    expect(
      (await browser.fetch("GET", "/auth/get-session")).body,
    ).toMatchObject({ user: { id: asha, name: "Asha" } });
    expect(await events("auth.sign_in")).toEqual([
      { method: "sso", person: asha },
    ]);
    expect((await events("team.sso_linked"))[0]).toEqual({
      member: asha,
      person: asha,
    });
    expect((await new Browser(t.base).fetch("GET", "/auth/sso")).body).toEqual({
      name: "Example Login",
    });
  });

  it("shows and stops, and approves nothing", async () => {
    const { browser } = await signIn();
    const { id } = await t.propose();
    expect((await browser.fetch("GET", `/actions/${id}`)).status).toBe(200);
    for (const [path, body] of [
      [`/actions/${id}/approve`, {}],
      ["/kill-switch", { on: false }],
      ["/step-up", { op: "approve", target: id }],
      ["/team/members", { name: "E", email: "e@x.com", role: "admin" }],
    ] as const)
      expect((await browser.fetch("POST", path, body)).status, path).toBe(403);
    expect((await t.get(id)).status).toBe("pending_approval");
    expect((await browser.fetch("POST", `/actions/${id}/deny`)).status).toBe(
      200,
    );
  });

  it("gives a person who left nothing, and ends an open session", async () => {
    const { browser } = await signIn();
    expect(await sees(browser)).toBe(200);
    await t.user("POST", `/team/members/${asha}/remove`);
    expect(await sees(browser)).toBe(401);
    expect((await signIn()).to).toBe(UNKNOWN);
    // Added again: a new person, who can use the same account.
    await add("Asha", "auditor");
    expect((await signIn()).to).toBe(HOME);
  });

  it("gives a person nothing who left before their first sign-in", async () => {
    await t.user("POST", `/team/members/${asha}/remove`);
    expect((await signIn()).to).toBe(UNKNOWN);
  });

  it("knows a person by their account, not by an address that moved", async () => {
    await signIn();
    // Somebody else got the address at the provider.
    idp.state.person = { ...ASHA, sub: "a-2" };
    const other = await signIn();
    expect(other.to).toBe(UNKNOWN);
    expect(await sees(other.browser)).toBe(401);
    // The person has another address there now.
    idp.state.person = { ...ASHA, email: "asha.rao@example.com" };
    expect((await signIn()).to).toBe(HOME);
  });

  it.each([
    ["an address that nobody in the team has", { email: "eve@example.com" }],
    ["an address that is not verified", { email_verified: false }],
    ["an address that is only called verified", { email_verified: "true" }],
    ["no word about it", { email_verified: undefined }],
    ["no address", { email: undefined }],
    ["an address with a letter that only looks alike", { email: "aſha@example.com" }], // prettier-ignore
    ["the owner's own user", { email: "owner@consent-layer.invalid" }],
    ["two addresses", { email: ["asha@example.com"] }],
  ])("refuses %s", async (_, over) => {
    idp.state.person = { ...ASHA, ...over };
    const { browser, to } = await signIn();
    expect(to).toBe(UNKNOWN);
    expect(await sees(browser)).toBe(401);
    expect(await events("auth.sign_in")).toEqual([]);
  });

  it("takes capital letters in the address", async () => {
    idp.state.person = { ...ASHA, email: "Asha@Example.com" };
    expect((await signIn()).to).toBe(HOME);
  });
});

describe("a provider that lies, or somebody in between", () => {
  it.each([
    ["another issuer", { iss: "https://evil.example" }],
    ["another client", { aud: "other" }],
    ["another nonce", { nonce: "x" }],
    ["no nonce", { nonce: undefined }],
    ["a token that is over", { iat: 1_000_000_000, exp: 1_000_000_300 }],
    ["no account", { sub: undefined }],
  ])("is refused with %s", async (_, twist) => {
    idp.state.twist = twist;
    const { browser, to } = await signIn();
    expect(to).toBe(FAILED);
    expect(await sees(browser)).toBe(401);
  });

  it.each(["none", "hmac", "stranger", "missing"] as const)(
    "is refused with a token whose signature is %s",
    async (forge) => {
      idp.state.forge = forge;
      const { browser, to } = await signIn();
      expect(to).toBe(FAILED);
      expect(await sees(browser)).toBe(401);
    },
  );

  it("counts failures once a minute, without what the provider said", async () => {
    // Those of the tests before this one.
    t.clock.advance(60_000);
    await t.sweep();
    await mark();
    idp.state.forge = "stranger";
    await signIn();
    await signIn();
    idp.state.forge = undefined;
    idp.state.person = { ...ASHA, email: "eve@example.com" };
    await signIn();
    t.clock.advance(60_000);
    await t.sweep();
    const [failures, ...more] = await events("auth.sign_in.failures");
    expect(more).toEqual([]);
    expect(failures).toMatchObject({ method: "sso", count: 3 });
    expect(JSON.stringify(failures)).not.toContain("eve");
  });

  it("answers 503 while the provider is down, and works again after it", async () => {
    const fresh = await startTestApi({
      env: { sso: idp.config },
      ssoOptions: { insecure: true },
    });
    try {
      idp.state.down = true;
      const start = () =>
        new Browser(fresh.base).fetch("POST", "/auth/sso/start", {});
      const { status, body } = await start();
      expect(status).toBe(503);
      expect(JSON.stringify(body)).toContain("Example Login does not answer");
      idp.state.down = false;
      expect((await start()).status).toBe(200);
    } finally {
      await fresh.close();
    }
  });
});

describe("the way back", () => {
  it("counts only in the browser that started, and once", async () => {
    const mine = new Browser(t.base);
    const url = idp.authorize(await begin(mine));
    // Somebody sends you their own link: you must not end up in their account, or they in yours.
    const other = new Browser(t.base);
    expect(await back(other, url)).toBe(FAILED);
    await begin(other);
    expect(await back(other, url)).toBe(FAILED);
    expect(await sees(other)).toBe(401);
    expect(await back(mine, url)).toBe(HOME);
    expect(await back(mine, url)).toBe(FAILED);
  });

  it("ends after ten minutes, and with a changed cookie", async () => {
    const late = new Browser(t.base);
    const url = idp.authorize(await begin(late));
    t.clock.advance(10 * 60_000 + 1);
    expect(await back(late, url)).toBe(FAILED);

    const browser = new Browser(t.base);
    const next = idp.authorize(await begin(browser));
    const [line = ""] = browser.setCookies;
    expect(line).toMatch(/^__Secure-consent\.sso=/);
    for (const attribute of [
      "HttpOnly",
      "Secure",
      "SameSite=Lax",
      "Max-Age=600",
    ])
      // prettier-ignore
      expect(line).toContain(attribute);
    const [name, value] = [...browser.cookies][0]!;
    // Nobody can read the state or the verifier in it.
    const { searchParams } = new URL(next);
    expect(Buffer.from(value, "base64url").toString("latin1")).not.toContain(
      searchParams.get("state"),
    );
    browser.cookies.set(
      name,
      `${value[0] === "A" ? "B" : "A"}${value.slice(1)}`,
    );
    expect(await back(browser, next)).toBe(FAILED);
  });

  it("goes to no address but our own", async () => {
    const browser = new Browser(t.base);
    const url = new URL(idp.authorize(await begin(browser)));
    for (const name of ["redirect", "callbackURL", "redirect_uri", "next"])
      url.searchParams.set(name, "https://evil.example");
    expect(await back(browser, url.toString())).toBe(HOME);
  });

  it("takes an answer of the provider that says no", async () => {
    const browser = new Browser(t.base);
    const asked = new URL(await begin(browser)).searchParams;
    const url = `${WEB_ORIGIN}/api/auth/sso/callback?error=access_denied&error_description=%3Cb%3Ex&state=${asked.get("state")}`;
    expect(await back(browser, url)).toBe(FAILED);
  });

  it("starts only from the app's own page", async () => {
    for (const browser of [
      new Browser(t.base, "https://evil.example", "cross-site"),
      new Browser(t.base, "https://evil.example", null),
    ])
      expect((await browser.fetch("POST", "/auth/sso/start", {})).status).toBe(
        403,
      );
    expect((await t.call("GET", "/auth/sso/start")).status).toBe(404);
  });
});

describe("without sso.json", () => {
  it("nobody can start or end a sign-in", async () => {
    const plain = await startTestApi();
    try {
      const browser = new Browser(plain.base);
      expect((await browser.fetch("GET", "/auth/sso")).body).toEqual({
        name: null,
      });
      for (const [method, path] of [
        ["POST", "/auth/sso/start"],
        ["GET", "/auth/sso/callback?code=1&state=2"],
      ] as const)
        expect((await browser.fetch(method, path)).status, path).toBe(404);
    } finally {
      await plain.close();
    }
  });
});
