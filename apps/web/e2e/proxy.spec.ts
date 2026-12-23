import { expect } from "@playwright/test";
import {
  approver,
  cspViolations,
  expectAccessible,
  raw,
  test,
  token,
  command,
} from "./helpers";

test("pages carry a fresh nonce on every script and break no CSP rule", async ({
  page,
  baseURL,
}) => {
  const outside: string[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).origin !== baseURL) outside.push(req.url());
  });
  const nonces: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    // A page that stays put: `/` sends a signed-out visitor on to /sign-in.
    const res = await page.goto("/sign-in");
    const headers = res?.headers() ?? {};
    const nonce = /'nonce-([^']+)'/.exec(
      headers["content-security-policy"] ?? "",
    )?.[1];
    expect(nonce).toBeTruthy();
    nonces.push(nonce ?? "");
    expect(headers).toMatchObject({
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-resource-policy": "same-origin",
      "x-frame-options": "DENY",
      "cache-control": "no-store",
    });
    expect(headers["strict-transport-security"]).toBeUndefined();
    expect(headers["x-powered-by"]).toBeUndefined();
    // Every script the server sent carries this request's nonce. Scripts Next's runtime adds
    // later have none and need none: 'strict-dynamic' trusts what a trusted script loads.
    const tags = (await res?.text())?.match(/<script\b[^>]*>/g) ?? [];
    expect(tags.length).toBeGreaterThan(0);
    for (const tag of tags) expect(tag).toContain(` nonce="${nonce}"`);
    await expect(
      page.getByRole("button", { name: "Sign in with a passkey" }),
    ).toBeVisible();
    expect(await cspViolations(page)).toEqual([]);
  }
  expect(nonces[0]).not.toBe(nonces[1]);
  expect(outside).toEqual([]);
});

test("the API answers through the app, as itself", async ({ request }) => {
  const session = await request.get("/api/auth/get-session");
  expect(session.status()).toBe(200);
  expect(await session.json()).toBeNull();
  // A forwarded host made up by the client is dropped before the API sees it.
  const forged = await request.get("/api/auth/get-session", {
    headers: { "x-forwarded-host": "evil.com" },
  });
  expect(forged.status()).toBe(200);
});

test("an approver token is never forwarded: through the app the API sees a session or nothing", async ({
  request,
}) => {
  const res = await request.get("/api/actions", {
    headers: {
      authorization: `Bearer ${token("approver", "GET", "/actions")}`,
    },
  });
  expect(res.status()).toBe(401);
  // Straight to the API, a token signed for that request works.
  expect((await approver("GET", "/actions")).status).toBe(200);
});

test("a host the app does not serve gets 421, and a junk forwarder token 401 at the API", async () => {
  const evil = await raw("/", { host: "evil.com" });
  expect(evil.status).toBe(421);
  expect(JSON.parse(evil.body)).toEqual({ message: "Unknown host" });
  const junk = await fetch(`${process.env.E2E_API_URL}/auth/get-session`, {
    headers: { "x-consent-forwarder": "junk" },
  });
  expect(junk.status).toBe(401);
});

test("paths that try to leave /api never reach another host", async () => {
  // Sent as written (a browser would resolve them first). The `..` is resolved before the proxy
  // looks: what is left is a page path, so the app answers it with its own 404, never the API.
  for (const path of ["/api/../auth/x", "/api/%2e%2e/auth/x"]) {
    const res = await raw(path);
    expect(res.status, path).toBe(404);
    expect(res.headers["content-type"], path).toMatch(/^text\/html/);
    expect(res.headers["content-security-policy"], path).toMatch(
      /^default-src 'self';/,
    );
  }
  // Next folds repeated slashes with a redirect on the same host, before the proxy runs...
  const slashes = await raw("/api//evil.com/x");
  expect(slashes.status).toBe(308);
  expect(slashes.headers.location).toBe("/api/evil.com/x");
  // ...and that path is the API's own (its 404), never another host.
  const there = await raw("/api/evil.com/x");
  expect(there.status).toBe(404);
  expect(JSON.parse(there.body)).toMatchObject({
    message: "Cannot GET /evil.com/x",
    statusCode: 404,
  });
});

test("a normal fetch() with a JSON body reaches the API: it sends Content-Length and fits the limit", async ({
  page,
}) => {
  await page.goto("/");
  const post = (code: string) =>
    page.evaluate(async (code) => {
      const res = await fetch("/api/enrollments/redeem", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      });
      return { status: res.status, body: await res.text() };
    }, code);
  const small = await post("x");
  expect(small.status).toBe(401);
  expect(JSON.parse(small.body)).toMatchObject({
    message: `This enrolment link is invalid, used or expired. Run ${command("enroll")} for a new one.`,
  });
  const big = await post("x".repeat(100 * 1024));
  // The API's schema refuses a code that long (400), not the proxy's limit (413).
  expect(big.status).toBe(400);
  expect(JSON.parse(big.body)).toMatchObject({ statusCode: 400 });
});

test("an unknown path: 404, a page that says so with the way back, and no CSP violation", async ({
  page,
}) => {
  const res = await page.goto("/no-such-page");
  expect(res?.status()).toBe(404);
  await expect(
    page.getByRole("heading", { name: "Page not found" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Go to the inbox" }),
  ).toHaveAttribute("href", "/");
  await expectAccessible(page);
  expect(await cspViolations(page)).toEqual([]);
});
