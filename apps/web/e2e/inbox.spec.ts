import { heldParamsHash } from "@consent-layer/core";
import { expect, type Locator, type Page } from "@playwright/test";
import {
  approver,
  auditOf,
  clearHeld,
  cspViolations,
  expectAccessible,
  forgetPairing,
  pairPhone,
  proposeHeld,
  saveSignedInSession,
  sessionFile,
  test,
  ulid,
  virtualAuthenticator,
  command,
} from "./helpers";

// Written as code points, never typed raw: a raw bidi control or look-alike in source is a hazard.
const RLO = String.fromCharCode(0x202e);
const ESC = String.fromCharCode(0x1b);
const CYRILLIC_A = String.fromCharCode(0x430);
const BEL = String.fromCharCode(0x07);

const SESSION = sessionFile("inbox");
const DENIED = "mail.send denied. Nothing was sent.";
const MARKER =
  "Contains characters this page can't show. Check it in the terminal.";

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
  await expect(card(page)).toContainText(`${command("approve")} ${older}`);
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
  await expect(card(page)).toContainText("Send email to 1 address");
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
    `${command("approve")} ${older}`,
  );

  // The queue: picking one puts it in focus and moves focus to it.
  const queue = page.getByRole("region", { name: "Also waiting" });
  await expect(queue.getByRole("button")).toHaveCount(1);
  await queue.getByRole("button").click();
  await expect(card(page)).toContainText(`${command("approve")} ${newer}`);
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
  const agent = `inbox-desktop-${ulid()}`;
  const first = await proposeHeld({ agent });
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
  // A desktop has no device key: the deny is the session's.
  expect(
    (await auditOf(agent)).find((e) => e.event_type === "action.denied")
      ?.payload,
  ).toMatchObject({ via: "session" });

  releaseRead();
  // Nothing to wait for when it works: give the page time to (wrongly) act on the late read.
  await page.waitForTimeout(500);
  await expect(card(page)).toContainText(second);
  await expect(page.getByText("1 waiting")).toBeVisible();
});

test("while a deny is on its way every Deny waits, and the card moves on only if it still shows that action (P2.1c re-check)", async ({
  page,
}) => {
  const first = await proposeHeld();
  const second = await proposeHeld();
  await page.goto("/");
  await expect(card(page)).toContainText(`${command("approve")} ${first}`);
  let releaseDeny = () => {};
  const held = new Promise<void>((resolve) => (releaseDeny = resolve));
  await page.route(`**/api/actions/${first}/deny`, async (route) => {
    await held;
    await route.continue();
  });
  const sent: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST") sent.push(new URL(req.url()).pathname);
  });
  await deny(page).click();
  await expect(
    card(page).getByRole("button", { name: "Denying…" }),
  ).toBeVisible();

  // Pick the other one while the deny is on its way: its Deny waits too, and does nothing.
  await page
    .getByRole("region", { name: "Also waiting" })
    .getByRole("button")
    .click();
  await expect(card(page)).toContainText(`${command("approve")} ${second}`);
  await expect(deny(page)).toHaveAttribute("aria-disabled", "true");
  await expect(deny(page)).not.toHaveAttribute("aria-busy", "true");
  await expectAccessible(page);
  await deny(page).click({ force: true });

  releaseDeny();
  await expect(page.getByText(DENIED, { exact: true }).first()).toBeVisible();
  await expect(page.getByText("1 waiting")).toBeVisible();
  // Still the one you picked: the card did not move under you.
  await expect(card(page)).toContainText(`${command("approve")} ${second}`);
  await expect(deny(page)).not.toHaveAttribute("aria-disabled", "true");
  expect(sent).toEqual([`/api/actions/${first}/deny`]);
  expect((await action(first)).status).toBe("denied");
  expect((await action(second)).status).toBe("pending_approval");
});

test("an action gone from the list whose read fails says so, never No longer waiting (P2.1c re-check)", async ({
  page,
}) => {
  await page.clock.install();
  const id = await proposeHeld();
  await page.goto("/");
  await expect(card(page)).toContainText(`${command("approve")} ${id}`);
  await page.route(listRead, (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/actions/${id}`, (route) =>
    route.fulfill({ status: 500, body: "Internal Server Error" }),
  );
  await page.clock.runFor(5_000);
  await expect(card(page)).toContainText(
    "Couldn't check this action. Reload to see it.",
  );
  await expect(card(page)).not.toContainText("No longer waiting.");
  await expect(deny(page)).toHaveCount(0);
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Couldn't check mail.send. Reload to see it." }),
  ).toHaveCount(1);
  await expectAccessible(page);
});

test("a deny the API refuses shows why, and nothing says Denied", async ({
  page,
}) => {
  const id = await proposeHeld();
  await page.goto("/");
  await expect(card(page)).toContainText(id);
  const { body } = await approver("GET", `/actions/${id}/params`);
  expect(
    (
      await approver("POST", `/actions/${id}/approve`, {
        content_hash: heldParamsHash((body as { params: unknown }).params),
      })
    ).status,
  ).toBe(200);
  await deny(page).click();
  await expect(alert(page, "Couldn't deny mail.send.")).toBeVisible();
  await expect(alert(page, "Couldn't deny mail.send.")).toBeFocused();
  await expect(page.getByText(DENIED)).toHaveCount(0);
  // The list was read again: it is no longer waiting, and the card stays until you move on.
  await expect(card(page)).toContainText("No longer waiting.");
  await expect(card(page)).toContainText(/It is now \w+/);
  await expect(deny(page)).toHaveCount(0);
  await expectAccessible(page);
  await card(page).getByRole("button", { name: "Close" }).click();
  await expect(
    page.getByRole("heading", { name: "Nothing needs you." }),
  ).toBeFocused();
});

test("an action that stops waiting while on the card stays there, saying so, until you move on (review L3)", async ({
  page,
}) => {
  await page.clock.install();
  const first = await proposeHeld();
  const second = await proposeHeld();
  await page.goto("/");
  await expect(card(page)).toContainText(`${command("approve")} ${first}`);
  // Denied in the terminal: the next read no longer lists it.
  expect((await approver("POST", `/actions/${first}/deny`)).status).toBe(200);
  await page.clock.runFor(5_000);
  await expect(card(page)).toContainText("No longer waiting.");
  await expect(card(page)).toContainText(
    "It is now denied (denied by the user).",
  );
  await expect(deny(page)).toHaveCount(0);
  await expect(copy(page)).toHaveCount(0);
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "mail.send is no longer waiting." }),
  ).toHaveCount(1);
  // The second one waits below it, not in its place, read after read.
  await page.clock.runFor(5_000);
  await expect(card(page)).toContainText("No longer waiting.");
  await expect(page.getByText("1 waiting")).toBeVisible();
  const queue = page.getByRole("region", { name: "Also waiting" });
  await expect(queue.getByRole("button")).toHaveCount(1);
  await expectAccessible(page);

  await card(page).getByRole("button", { name: "Next waiting action" }).click();
  await expect(card(page)).toContainText(`${command("approve")} ${second}`);
  await expect(
    card(page).getByRole("heading", { name: "mail.send" }),
  ).toBeFocused();
});

test("More are waiting only when more than 200 wait (review, Info 9)", async ({
  page,
}) => {
  const real = (await approver("GET", `/actions/${await proposeHeld()}`))
    .body as Record<string, unknown>;
  const many = Array.from({ length: 200 }, () => ({ ...real, id: ulid() }));
  let more: unknown[] = [];
  await page.route(listRead, (route) =>
    route.fulfill({
      json: new URL(route.request().url()).searchParams.has("after")
        ? more
        : many,
    }),
  );
  await page.clock.install();
  await page.goto("/");
  await expect(page.getByText("200 waiting")).toBeVisible();
  await expect(page.getByText("More are waiting")).toHaveCount(0);
  more = [{ ...real, id: ulid() }];
  await page.clock.runFor(5_000);
  await expect(page.getByText("More are waiting")).toBeVisible();
});

test("the expiry ticks for the eye, is announced at 5 minutes, 1 minute and the end; the window closes, and only a read says Expired (review L4)", async ({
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
  const closed = page
    .getByRole("status")
    .filter({ hasText: "The approval window for mail.send closed." });
  await expect(closed).toHaveCount(1);
  await expect(card(page)).toContainText("Approval window closed.");
  await expect(deny(page)).toHaveCount(0);
  // The visible countdown is hidden from screen readers; they get the end time once instead.
  await expect(
    card(page).locator('[aria-hidden="true"]', { hasText: "Window closed" }),
  ).toHaveCount(1);
  // The browser's clock is not the API's: the API (real time) still lists it as waiting. A read
  // may still be on its way, with the next poll not yet scheduled: advance until one is answered.
  await expect(async () => {
    const read = page.waitForResponse(
      (res) => new URL(res.url()).pathname === "/api/actions",
      { timeout: 1_000 },
    );
    await page.clock.runFor(5_000);
    await read;
  }).toPass();
  await expect(card(page)).toContainText("Approval window closed.");
  await expect(card(page)).not.toContainText("Expired");

  // A read that shows it expired is what says so.
  const body = (await approver("GET", `/actions/${id}`)).body as object;
  await page.route(listRead, (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/actions/${id}`, (route) =>
    route.fulfill({
      json: {
        ...body,
        status: "expired",
        status_reason: "no answer before the approval window closed",
      },
    }),
  );
  await expect(async () => {
    await page.clock.runFor(5_000);
    await expect(card(page)).toContainText("No longer waiting.", {
      timeout: 1_000,
    });
  }).toPass();
  await expect(card(page)).toContainText("Expired. Nothing was run.");
  await expect(
    page.getByRole("status").filter({
      hasText: "mail.send is no longer waiting. Expired. Nothing was run.",
    }),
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
    preview: ["to", "subject", "html", "note", "lines", "hidden", "big"],
    params: {
      to: `bob@p${CYRILLIC_A}ypal.com`,
      subject: "Plain subject",
      html: '<img src=x onerror="window.pwned=1">',
      note: `${RLO}gnp.exe`,
      lines: `one\ntwo ${ESC}[31mred`,
      // An escape sequence hides the text inside it from the page: the marker must still show.
      hidden: `${ESC}]attacker@evil.example, ${BEL}boss@company.example`,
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
  expect(text).not.toContain("attacker@evil.example");

  // The look-alike, the bidi control, the line break and escape, and the hidden text.
  await expect(card(page).getByText(MARKER)).toHaveCount(4);
  await expect(card(page).getByRole("row", { name: /hidden/ })).toContainText(
    MARKER,
  );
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

test("Tab order: skip link, Stop everything, Inbox, Timeline, Rules, Sign out", async ({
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
    page.getByRole("link", { name: "Rules" }),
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

test.describe("on a paired phone", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("Deny left, with the phone's proof; Review and approve in Approve's place, same size", async ({
    page,
  }) => {
    await virtualAuthenticator(page);
    await pairPhone(page);
    const agent = `inbox-phone-${ulid()}`;
    const id = await proposeHeld({ agent });
    await page.goto("/");
    const review = card(page).getByRole("link", { name: "Review and approve" });
    await expect(review).toHaveAttribute("href", `/approvals/${id}`);
    await expect(copy(page)).toHaveCount(0);
    // Measured once the card's entrance is over: it moves both.
    await page.evaluate(() =>
      Promise.all(document.getAnimations().map((a) => a.finished)),
    );
    const [d, r] = await Promise.all([
      deny(page).boundingBox(),
      review.boundingBox(),
    ]);
    expect(d!.x).toBeLessThan(r!.x);
    expect(r!.y).toBe(d!.y);
    expect(r!.width).toBe(d!.width);
    expect(r!.height).toBe(d!.height);
    await expectAccessible(page);

    await deny(page).click();
    await expect(page.getByText(DENIED, { exact: true }).first()).toBeVisible();
    expect(
      (await auditOf(agent)).find((e) => e.event_type === "action.denied")
        ?.payload,
    ).toMatchObject({ via: "device" });
    expect(await cspViolations(page)).toEqual([]);
  });

  test("a device key the API refuses never stops a deny: it goes again without the proof", async ({
    page,
  }) => {
    await virtualAuthenticator(page);
    await pairPhone(page);
    const agent = `inbox-refused-${ulid()}`;
    const id = await proposeHeld({ agent });
    await page.goto("/");
    await expect(deny(page)).toBeVisible();
    // As after re-pairing elsewhere: the stored key no longer names a paired phone.
    await forgetPairing(page);
    const proofs: (string | null)[] = [];
    await page.route(`**/api/actions/${id}/deny`, (route) => {
      proofs.push(route.request().headers()["x-consent-device"] ?? null);
      return route.continue();
    });
    await deny(page).click();
    await expect(page.getByText(DENIED, { exact: true }).first()).toBeVisible();
    expect(proofs).toHaveLength(2);
    expect(proofs[0]).not.toBeNull();
    expect(proofs[1]).toBeNull();
    expect(
      (await auditOf(agent)).find((e) => e.event_type === "action.denied")
        ?.payload,
    ).toMatchObject({ via: "session" });
    expect(await cspViolations(page)).toEqual([]);
  });
});
