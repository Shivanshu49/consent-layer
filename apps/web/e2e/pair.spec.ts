import { createHash } from "node:crypto";
import { pairingCode, pairingInput } from "@consent-layer/core/phone";
import { type Page, expect } from "@playwright/test";
import {
  approver,
  clearHeld,
  cspViolations,
  enrolmentLink,
  expectAccessible,
  pairPhone,
  phoneLink,
  proposeHeld,
  storedFingerprint,
  test,
  ulid,
  virtualAuthenticator,
  command,
} from "./helpers";

const USED = `This link was used or has expired. Don't type any code in your terminal. Press Ctrl-C there, then run ${command("enroll --phone")} for a new one.`;
const DONE =
  "You have 5 minutes. Then sign in here with the passkey you just made.";

/** As iOS Safari (a tab: false) or the Home Screen app (true) report themselves. */
const asIos = (page: Page, standalone: boolean) =>
  page.addInitScript((value) => {
    Object.defineProperty(Navigator.prototype, "standalone", {
      configurable: true,
      get: () => value,
    });
  }, standalone);

/** Counts the redeem requests the page sends: the code is spent by the first. */
async function redeems(page: Page) {
  const seen: string[] = [];
  await page.route("**/api/enrollments/redeem", (route) => {
    seen.push(route.request().postData() ?? "");
    return route.continue();
  });
  return seen;
}

/** Holds matching requests until the returned function is called: the pending state. */
async function hold(page: Page, pattern: string) {
  let release = () => {};
  await page.route(pattern, async (route) => {
    await new Promise<void>((resolve) => (release = resolve));
    await route.continue().catch(() => undefined);
  });
  return () => release();
}

/** The page's own alert (Next's route announcer is one too). */
const pageAlert = (page: Page) => page.locator("main").getByRole("alert");

const pairButton = (page: Page) =>
  page.getByRole("button", { name: "Pair this phone" });

test("a phone pairs: Pair, its passkey, the code to type in the terminal, then sign in", async ({
  page,
}) => {
  await virtualAuthenticator(page);
  const { id, url } = await phoneLink();
  await page.goto(url);
  // The code leaves the address bar at once.
  await expect(page).toHaveURL(/\/pair$/);
  await expect(
    page.getByRole("heading", { name: "Pair this phone" }),
  ).toBeVisible();
  await expect(
    page.getByText("Use the phone you'll approve with. Don't pair a computer."),
  ).toBeVisible();
  // Numbered plain steps.
  await expect(page.getByRole("listitem")).toHaveText([
    "Tap Pair this phone, then make a passkey when your phone asks.",
    "Type the code this page shows into your terminal.",
    "Sign in here with that passkey.",
  ]);
  await expectAccessible(page);

  const redeemed = page.waitForResponse((r) =>
    r.url().endsWith("/api/enrollments/redeem"),
  );
  const release = await hold(page, "**/api/auth/passkey/verify-registration");
  await pairButton(page).click();
  await expect(
    page.getByRole("button", { name: "Waiting for your passkey…" }),
  ).toBeFocused();
  await expectAccessible(page);
  release();

  const heading = page.getByRole("heading", {
    name: "Type this code in your terminal",
  });
  await expect(heading).toBeFocused();
  const { pairing_token } = (await (await redeemed).json()) as {
    pairing_token: string;
  };
  // Pending until the API takes it after sign-in; nothing replaced yet.
  const fingerprint = await storedFingerprint(page, "pending-key");
  expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(await storedFingerprint(page)).toBeNull();
  const code = pairingCode(
    createHash("sha256")
      .update(pairingInput({ token: pairing_token, fingerprint: fingerprint! }))
      .digest("hex"),
  );
  // In groups of 4, as the terminal's question shows it.
  const shown = code.replace("-", " ");
  expect(shown).toMatch(/^[0-9A-Z]{4} [0-9A-Z]{4}$/);
  await expect(page.getByText(shown, { exact: true })).toBeVisible();
  await expect(page.getByText(DONE)).toBeVisible();
  // The code is large and sits with its heading.
  const size = await page
    .getByText(shown, { exact: true })
    .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBeGreaterThanOrEqual(32);
  await expectAccessible(page);

  const activated = await approver("POST", `/enrollments/${id}/activate`, {
    pairing_code: shown,
  });
  expect(activated.status).toBe(200);
  expect(activated.body).toMatchObject({
    channel: "phone",
    device_key: fingerprint,
  });
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/:\d+\/$/);
  expect(await cspViolations(page)).toEqual([]);
  await approver(
    "POST",
    `/passkeys/${(activated.body as { id: string }).id}/revoke`,
  );
});

test("the same link again says it was used, and makes no key", async ({
  page,
  browser,
}) => {
  await virtualAuthenticator(page);
  const { url } = await phoneLink();
  await page.goto(url);
  await pairButton(page).click();
  await expect(
    page.getByRole("heading", { name: "Type this code in your terminal" }),
  ).toBeVisible();

  const other = await browser.newContext();
  const second = await other.newPage();
  await virtualAuthenticator(second);
  await second.goto(url);
  await pairButton(second).click();
  const used = pageAlert(second).filter({ hasText: USED });
  await expect(used).toBeVisible();
  await expect(used).toBeFocused();
  await expect(pairButton(second)).toHaveCount(0);
  expect(await storedFingerprint(second, "pending-key")).toBeNull();
  await expectAccessible(second);
  await other.close();
});

test("in an iPhone's Safari tab: Home Screen first, the link to copy, no key made and nothing redeemed", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await asIos(page, false);
  const sent = await redeems(page);
  const { url } = await phoneLink();
  await page.goto(url);
  await expect(
    page.getByRole("heading", {
      name: "Add Consent Layer to your Home Screen first",
    }),
  ).toBeVisible();
  await expect(page.getByRole("listitem")).toHaveText([
    "Tap Copy link.",
    "Tap Share, then Add to Home Screen.",
    "Open Consent Layer from your Home Screen, tap Pair this phone, and paste the link.",
  ]);
  await expect(pairButton(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Copy link" }).click();
  await expect(page.getByRole("button", { name: "Link copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);
  await expectAccessible(page);
  expect(sent).toEqual([]);
  expect(await storedFingerprint(page, "pending-key")).toBeNull();
  expect(await cspViolations(page)).toEqual([]);
});

test("in the Home Screen app: the pasted link pairs; sign-in leads there", async ({
  page,
}) => {
  await asIos(page, true);
  await virtualAuthenticator(page);
  await page.goto("/sign-in");
  await page.getByRole("link", { name: "Pair this phone" }).click();
  await expect(page).toHaveURL(/\/pair$/);
  const field = page.getByLabel("Pairing link");
  await field.fill("https://example.com/pair#nope");
  await pairButton(page).click();
  await expect(pageAlert(page)).toHaveText(
    "This isn't a pairing link. Copy the whole link again, then paste it here.",
  );
  const { url } = await phoneLink();
  await field.fill(url);
  await pairButton(page).click();
  await expect(
    page.getByRole("heading", { name: "Type this code in your terminal" }),
  ).toBeVisible();
  expect(await storedFingerprint(page, "pending-key")).toMatch(
    /^[0-9a-f]{64}$/,
  );
});

test("without a link, outside the Home Screen app: how to get one, nothing to press", async ({
  page,
}) => {
  await page.goto("/pair");
  await expect(
    page.getByText(
      `To pair this phone, run ${command("enroll --phone")} in your terminal and scan the QR code with this phone's camera.`,
    ),
  ).toBeVisible();
  await expect(page.getByRole("button")).toHaveCount(0);
  await expectAccessible(page);
});

test("a cancelled passkey says so; trying again reuses the same key and spends the code once", async ({
  page,
}) => {
  const auth = await virtualAuthenticator(page);
  const sent = await redeems(page);
  const { url } = await phoneLink();
  await page.goto(url);
  await auth.setVerified(false);
  await pairButton(page).click();
  await expect(pageAlert(page)).toHaveText(
    "Cancelled or timed out. Try again.",
  );
  await expect(page.getByText(/^NotAllowedError: \S/)).toBeVisible();
  await expect(pairButton(page)).toBeFocused();
  await auth.setVerified(true);
  await pairButton(page).click();
  await expect(
    page.getByRole("heading", { name: "Type this code in your terminal" }),
  ).toBeVisible();
  await expect(page.getByText(/^NotAllowedError: /)).toHaveCount(0);
  expect(sent).toHaveLength(1);
  const { device_key } = JSON.parse(sent[0]!) as { device_key: string };
  expect(
    createHash("sha256")
      .update(Buffer.from(device_key, "base64url"))
      .digest("hex"),
  ).toBe(await storedFingerprint(page, "pending-key"));
});

test("user activation: a retry after a cancelled passkey asks for the passkey straight away, with no new options until a minute has passed", async ({
  page,
}) => {
  const auth = await virtualAuthenticator(page);
  await page.clock.install();
  const options: string[] = [];
  await page.route(
    "**/api/auth/passkey/generate-register-options*",
    (route) => {
      options.push(route.request().url());
      return route.continue();
    },
  );
  const { url } = await phoneLink();
  await page.goto(url);
  await auth.setVerified(false);
  await pairButton(page).click();
  await expect(pageAlert(page)).toHaveText(
    "Cancelled or timed out. Try again.",
  );
  await pairButton(page).click();
  await expect(pageAlert(page)).toHaveText(
    "Cancelled or timed out. Try again.",
  );
  expect(options).toHaveLength(1);
  await page.clock.fastForward(61_000);
  await auth.setVerified(true);
  await pairButton(page).click();
  await expect(
    page.getByRole("heading", { name: "Type this code in your terminal" }),
  ).toBeVisible();
  expect(options).toHaveLength(2);
});

test("a browser that can't keep the key says so before anything is spent", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", { get: () => undefined });
  });
  const sent = await redeems(page);
  const { url } = await phoneLink();
  await page.goto(url);
  await pairButton(page).click();
  await expect(pageAlert(page)).toHaveText(
    "This browser can't keep the phone's key. Turn off private browsing, then open the link again.",
  );
  expect(sent).toEqual([]);
});

test("links for the other page: a computer's on /pair, a phone's on /enroll", async ({
  page,
}) => {
  await virtualAuthenticator(page);
  const desktop = await enrolmentLink();
  await page.goto(desktop.url.replace("/enroll#", "/pair#"));
  await pairButton(page).click();
  const refused = pageAlert(page);
  await expect(refused).toHaveText(
    `This link adds a passkey on a computer. Open it in your computer's browser, or run ${command("enroll --phone")} to pair a phone.`,
  );
  await expect(refused).toBeFocused();
  await expect(pairButton(page)).toHaveCount(0);
  expect(await storedFingerprint(page, "pending-key")).toBeNull();

  const phone = await phoneLink();
  await page.goto(phone.url.replace("/pair#", "/enroll#"));
  await page.getByRole("button", { name: "Add passkey" }).click();
  const scan = pageAlert(page);
  await expect(scan).toHaveText(
    "This is a phone pairing link. Scan the QR code in your terminal with your phone.",
  );
  await expect(scan).toBeFocused();
  await expect(page.getByRole("button", { name: "Add passkey" })).toHaveCount(
    0,
  );
});

test("the main button sits in the thumb zone on a phone, at least 48 px high", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { url } = await phoneLink();
  await page.goto(url);
  const box = await pairButton(page).boundingBox();
  expect(box?.height).toBeGreaterThanOrEqual(48);
  // The lower third of the screen.
  expect(box!.y).toBeGreaterThan((844 * 2) / 3);
});

test("a second pairing that fails leaves this phone's working key in place", async ({
  page,
}) => {
  // Only an unpaired terminal can turn off a switch left on by an earlier test.
  await clearHeld();
  const before = await virtualAuthenticator(page);
  const first = await pairPhone(page);
  // A new link, with another authenticator (one refuses a second passkey for the site): the
  // passkey is made and the phone shows its code, but the terminal never takes it.
  await before.remove();
  await virtualAuthenticator(page);
  const { id, url } = await phoneLink();
  await page.goto(url);
  await pairButton(page).click();
  await expect(page.getByText(/^[0-9A-Z]{4} [0-9A-Z]{4}$/)).toBeVisible();
  const fresh = await storedFingerprint(page, "pending-key");
  expect(fresh).toMatch(/^[0-9a-f]{64}$/);
  expect(fresh).not.toBe(first.fingerprint);
  for (let i = 0; i < 3; i++)
    await approver("POST", `/enrollments/${id}/activate`, {
      pairing_code: "0000 0000",
    });
  // Back in the app, still signed in with the first passkey: the API refuses the new key, and the
  // first one stays in use and still signs.
  const waiting = page.waitForResponse("**/api/push/waiting");
  await page.goto("/");
  expect((await waiting).status()).toBe(403);
  expect(await storedFingerprint(page)).toBe(first.fingerprint);
  const held = await proposeHeld({ agent: `pair-again-${ulid()}`, risk: 2 });
  await page.goto(`/approvals/${held}`);
  await expect(page.getByRole("button", { name: "Approve" })).toBeVisible();
});
