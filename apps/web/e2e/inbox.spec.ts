import { expect, type Locator, type Page } from "@playwright/test";
import {
  approver,
  clearHeld,
  cspViolations,
  expectAccessible,
  proposeHeld,
  saveSignedInSession,
  sessionFile,
  test,
} from "./helpers";

// Written as code points, never typed raw: a raw bidi control or look-alike in source is a hazard.
const RLO = String.fromCharCode(0x202e);
const ESC = String.fromCharCode(0x1b);
const CYRILLIC_A = String.fromCharCode(0x430);

const SESSION = sessionFile("inbox");
const DENIED = "Denied. Nothing was sent.";
const MARKER = "Contains non-Latin letters. Check it in the terminal.";

const card = (page: Page) => page.getByRole("article");
const deny = (page: Page) => card(page).getByRole("button", { name: "Deny" });
const copy = (page: Page) =>
  card(page).getByRole("button", { name: "Copy approve command" });
const alert = (page: Page, text: string) =>
  page.getByRole("alert").filter({ hasText: text });
/** Reads of the waiting list (GET /api/actions), not deny or cancel. */
const listRead = (url: URL) => url.pathname === "/api/actions";
const background = (button: Locator) =>
  button.evaluate((el) => getComputedStyle(el).backgroundColor);
const TRANSPARENT = "rgba(0, 0, 0, 0)";
/** A design token as the browser computes it, e.g. --accent as rgb(...). */
const token = (page: Page, name: string) =>
  page.evaluate((name) => {
    const probe = document.createElement("div");
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, name);
/** Red is for errors and the kill switch only: never on Deny. */
async function expectNoRed(page: Page, button: Locator) {
  const red = await token(page, "--danger");
  const style = await button.evaluate((el) => {
    const s = getComputedStyle(el);
    return [s.color, s.backgroundColor, s.borderTopColor];
  });
  expect(style).not.toContain(red);
}

async function action(id: string) {
  const res = await approver("GET", `/actions/${id}`);
  expect(res.status).toBe(200);
  return res.body as {
    reason: string;
    rule_id: string;
    status: string;
    expires_at: string;
  };
}

test.use({ storageState: SESSION });
test.beforeAll(({ browser }) => saveSignedInSession(browser, SESSION));
test.beforeEach(clearHeld);

test("with nothing waiting, the inbox says so", async ({ page }) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Nothing needs you." }),
  ).toBeVisible();
  await expectAccessible(page);
});

test("the oldest waiting action is in focus: preview, why, expiry, Deny left and the approve command right", async ({
  page,
  context,
}) => {
  const older = await proposeHeld();
  const newer = await proposeHeld();
  await page.goto("/");
  await expect(card(page)).toContainText(`pnpm consent:approve ${older}`);
  await expect(page.getByText("2 waiting")).toBeVisible();
  await expect(
    card(page).getByRole("heading", { name: "mail.send" }),
  ).toBeVisible();
  await expect(card(page)).toContainText(
    "e2e-agent wants to run this (server mail, tool send_email).",
  );
  await expect(card(page)).toContainText(
    "deletes, pays, shares, changes access or runs commands (level 3 of 3)",
  );
  await expect(card(page)).toContainText("the agent");
  await expect(card(page)).toContainText("Expires in");
  await expect(
    card(page).getByRole("table", { name: "What it would do" }),
  ).toContainText("bob@example.com");
  await expect(card(page)).toContainText(
    "1 field hidden. Your terminal shows every param.",
  );

  const { reason, rule_id } = await action(older);
  const why = card(page).getByText("Why am I asked?");
  await why.click();
  await expect(card(page).locator("details")).toContainText(reason);
  await expect(card(page).locator("details")).toContainText(rule_id);

  // Same size, Deny always left; the copy button is the filled one for the agent's own call.
  const [d, c] = [
    await deny(page).boundingBox(),
    await copy(page).boundingBox(),
  ];
  expect(d && c).toBeTruthy();
  if (!d || !c) return;
  expect(d.x + d.width).toBeLessThanOrEqual(c.x);
  expect(d.y).toBeCloseTo(c.y, 0);
  expect(d.height).toBeGreaterThanOrEqual(48);
  expect(c.height).toBeCloseTo(d.height, 0);
  expect(c.width).toBeCloseTo(d.width, 0);
  expect(await background(deny(page))).toBe(TRANSPARENT);
  expect(await background(copy(page))).toBe(await token(page, "--accent"));
  await expectNoRed(page, deny(page));
  await expectAccessible(page);

  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await copy(page).click();
  await expect(
    card(page).getByRole("button", { name: "Copied" }),
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    `pnpm consent:approve ${older}`,
  );

  // The queue: picking one puts it in focus and moves focus to it.
  const queue = page.getByRole("region", { name: "Also waiting" });
  await expect(queue.getByRole("button")).toHaveCount(1);
  await queue.getByRole("button").click();
  await expect(card(page)).toContainText(`pnpm consent:approve ${newer}`);
  await expect(
    card(page).getByRole("heading", { name: "mail.send" }),
  ).toBeFocused();
  expect(await cspViolations(page)).toEqual([]);
});

test("content the agent read makes Deny the filled button, in the primary colour", async ({
  page,
}) => {
  await proposeHeld({
    risk: 2,
    provenance: "untrusted_content",
    provenance_detail: "follows a tool result from mail.read",
  });
  await page.goto("/");
  await expect(card(page)).toContainText(
    "Content the agent read asked for this, not you.",
  );
  // Filled with the primary colour, never red.
  expect(await background(deny(page))).toBe(await token(page, "--accent"));
  expect(await background(copy(page))).toBe(TRANSPARENT);
  await expectNoRed(page, deny(page));
  await card(page).getByText("Why am I asked?").click();
  await expect(card(page).locator("details")).toContainText(
    "follows a tool result from mail.read",
  );
  await expectAccessible(page);
});

test("Deny shows Denying… until the API answers, then Denied, and focus moves to the next card; a read sent before it does not bring it back", async ({
  page,
}) => {
  await page.clock.install();
  const first = await proposeHeld();
  const second = await proposeHeld();
  await page.goto("/");
  await expect(card(page)).toContainText(first);

  // A read of the list that leaves now (both waiting) and answers only after the deny.
  let fetched = () => {};
  const read = new Promise<void>((resolve) => (fetched = resolve));
  let releaseRead = () => {};
  await page.route(
    listRead,
    async (route) => {
      const response = await route.fetch();
      fetched();
      await new Promise<void>((resolve) => (releaseRead = resolve));
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.clock.runFor(5_000);
  await read;

  let releaseDeny = () => {};
  await page.route(`**/api/actions/${first}/deny`, async (route) => {
    await new Promise<void>((resolve) => (releaseDeny = resolve));
    await route.continue();
  });
  await deny(page).click();
  const denying = card(page).getByRole("button", { name: "Denying…" });
  await expect(denying).toHaveAttribute("aria-busy", "true");
  await expect(denying).toBeFocused();
  await expectAccessible(page);
  releaseDeny();

  await expect(page.getByText(DENIED, { exact: true }).first()).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: DENIED }),
  ).toHaveCount(1);
  await expect(card(page)).toContainText(second);
  await expect(
    card(page).getByRole("heading", { name: "mail.send" }),
  ).toBeFocused();
  expect((await action(first)).status).toBe("denied");

  releaseRead();
  // Nothing to wait for when it works: give the page time to (wrongly) act on the late read.
  await page.waitForTimeout(500);
  await expect(card(page)).toContainText(second);
  await expect(page.getByText("1 waiting")).toBeVisible();
});

test("a deny the API refuses shows why, and nothing says Denied", async ({
  page,
}) => {
  const id = await proposeHeld();
  await page.goto("/");
  await expect(card(page)).toContainText(id);
  expect((await approver("POST", `/actions/${id}/approve`)).status).toBe(200);
  await deny(page).click();
  await expect(alert(page, "Couldn't deny mail.send.")).toBeVisible();
  await expect(alert(page, "Couldn't deny mail.send.")).toBeFocused();
  await expect(page.getByText(DENIED)).toHaveCount(0);
  // The list was read again: it is no longer waiting.
  await expect(
    page.getByRole("heading", { name: "Nothing needs you." }),
  ).toBeVisible();
  await expectAccessible(page);
});

test("the expiry ticks for the eye, is announced at 5 minutes, 1 minute and the end, then the card says Expired", async ({
  page,
}) => {
  await page.clock.install();
  const id = await proposeHeld();
  const { expires_at } = await action(id);
  await page.goto("/");
  await expect(card(page)).toContainText("Expires in");
  const said = page.getByRole("status").filter({ hasText: "mail.send" });
  const left = async () =>
    Date.parse(expires_at) - (await page.evaluate(() => Date.now()));

  await page.clock.fastForward((await left()) - 302_000);
  await expect(card(page)).toContainText("Expires in 5:0");
  await expect(said).toHaveCount(0);
  await page.clock.fastForward(3_000);
  await expect(said).toHaveText("mail.send expires in 5 minutes.");
  await page.clock.fastForward(30_000);
  await expect(card(page)).toContainText("Expires in 4:2");
  await expect(said).toHaveText("mail.send expires in 5 minutes.");
  await page.clock.fastForward((await left()) - 59_000);
  await expect(said).toHaveText("mail.send expires in 1 minute.");
  await page.clock.fastForward(60_000);
  await expect(said).toHaveText("mail.send expired.");
  await expect(card(page)).toContainText("Expired. Nothing was run.");
  await expect(deny(page)).toHaveCount(0);
  // The visible countdown is hidden from screen readers; they get the end time once instead.
  await expect(
    card(page).locator('[aria-hidden="true"]', { hasText: "Expired" }),
  ).toHaveCount(1);
});

test("a read that fails keeps the last list and says what to do; the next one clears it", async ({
  page,
}) => {
  await page.clock.install();
  await proposeHeld();
  await page.goto("/");
  await expect(card(page)).toBeVisible();
  const refuse = (route: { fulfill: (o: object) => Promise<void> }) =>
    route.fulfill({ status: 401, json: { message: "Unauthorized" } });
  await page.route(listRead, refuse);
  await page.clock.runFor(5_000);
  await expect(
    alert(
      page,
      "Couldn't load waiting actions. Your session ended. Sign in again.",
    ),
  ).toBeVisible();
  await expect(card(page)).toBeVisible();
  await expectAccessible(page);
  await page.unroute(listRead, refuse);
  await page.clock.runFor(5_000);
  await expect(alert(page, "Couldn't load")).toHaveCount(0);
});

test("hostile text is plain text, cut and clean; a look-alike letter is marked in words", async ({
  page,
}) => {
  await proposeHeld({
    preview: ["to", "subject", "html", "note", "lines", "big"],
    params: {
      to: `bob@p${CYRILLIC_A}ypal.com`,
      subject: "Plain subject",
      html: '<img src=x onerror="window.pwned=1">',
      note: `${RLO}gnp.exe`,
      lines: `one\ntwo ${ESC}[31mred`,
      big: "x".repeat(100_000),
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(card(page)).toContainText("Plain subject");
  await expect(card(page).locator("img")).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as { pwned?: number }).pwned),
  ).toBeUndefined();
  const text = (await card(page).textContent()) ?? "";
  expect(text).not.toContain(RLO);
  expect(text).not.toContain(ESC);
  expect(text).toContain('<img src=x onerror="window.pwned=1">');
  expect(text).toContain("one ⏎ two red");
  expect(text).toContain("1 value cut short (…).");

  await expect(card(page).getByText(MARKER)).toHaveCount(2);
  await expect(
    card(page).getByRole("row", { name: /Recipient/ }),
  ).toContainText(MARKER);
  await expect(
    card(page).getByRole("row", { name: /Subject/ }),
  ).not.toContainText(MARKER);
  await expect(
    card(page)
      .getByRole("row", { name: /Recipient/ })
      .locator("svg"),
  ).toHaveCount(1);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await expectAccessible(page);
  expect(await cspViolations(page)).toEqual([]);
});

test("Stop everything clears the inbox at once, without waiting for the next read", async ({
  page,
}) => {
  // Page time stands still: no poll runs by itself, so only the tap can make the inbox read again.
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1_000);
  await proposeHeld();
  await proposeHeld();
  await page.goto("/");
  await expect(page.getByText("2 waiting")).toBeVisible();
  try {
    await page.getByRole("button", { name: "Stop everything" }).click();
    const status = page
      .getByRole("region", { name: "Kill switch" })
      .getByText("Kill switch on · 2 held actions cancelled");
    await expect(status).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Nothing needs you." }),
    ).toBeVisible();
    await expect(card(page)).toHaveCount(0);
    // The bar keeps focus on what the tap did; the inbox does not take it.
    await expect(status).toBeFocused();
  } finally {
    expect((await approver("POST", "/kill-switch", { on: false })).status).toBe(
      200,
    );
  }
});

test("Tab order: skip link, Stop everything, Inbox, Timeline, Sign out", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Stop everything" }),
  ).toBeVisible();
  for (const target of [
    page.getByRole("link", { name: "Skip to main content" }),
    page.getByRole("button", { name: "Stop everything" }),
    page.getByRole("link", { name: "Inbox" }),
    page.getByRole("link", { name: "Timeline" }),
    page.getByRole("button", { name: "Sign out" }),
  ]) {
    await page.keyboard.press("Tab");
    await expect(target).toBeFocused();
  }
  await expect(page.getByRole("link", { name: "Inbox" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});
