import { expect, type Page } from "@playwright/test";
import {
  approver,
  clearHeld,
  cspViolations,
  enrolAndActivate,
  expectAccessible,
  proposeHeld,
  saveSignedInSession,
  sessionFile,
  signIn,
  test,
  virtualAuthenticator,
  command,
} from "./helpers";

const SESSION = sessionFile("kill-switch");
const bar = (page: Page) => page.getByRole("region", { name: "Kill switch" });
const stop = (page: Page) =>
  page.getByRole("button", { name: "Stop everything" });
const TERMINAL_ON = `Couldn't turn the kill switch on. Try again, or run ${command("kill-switch on")} in your terminal.`;

/** Page time stands still: a check runs only on load or when the test moves the clock. */
async function pauseClock(page: Page) {
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1_000);
}

/** Every state of the bar names itself in words and shows an icon, never colour alone. */
async function expectWordsAndIcon(page: Page, words: string) {
  await expect(bar(page)).toContainText(words);
  await expect(bar(page).locator("svg").first()).toBeVisible();
}

test("signed out, the app sends you to sign in", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in$/);
});

test.describe("signed in", () => {
  test.use({ storageState: SESSION });

  test.beforeAll(({ browser }) => saveSignedInSession(browser, SESSION));

  test.beforeEach(async () => {
    expect((await approver("POST", "/kill-switch", { on: false })).status).toBe(
      200,
    );
  });

  test("one tap stops everything, and turning it off is left to the terminal", async ({
    page,
    context,
  }) => {
    // Another file can leave an action: the bar counts them all.
    await clearHeld();
    await proposeHeld();
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
    await expectWordsAndIcon(page, "Kill switch off");
    const button = stop(page);
    expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await expect(button.locator("svg")).toHaveCount(1);
    await expectAccessible(page);

    let posts = 0;
    let release = () => {};
    await page.route("**/api/kill-switch", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posts += 1;
      await new Promise<void>((resolve) => (release = resolve));
      await route.continue();
    });
    await button.click();
    const stopping = page.getByRole("button", { name: "Stopping…" });
    await expect(stopping).toHaveAttribute("aria-busy", "true");
    await expect(stopping.locator("svg")).toHaveCount(1);
    expect((await stopping.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await expectWordsAndIcon(page, "Kill switch off");
    await expectAccessible(page);
    // A second tap while the first is on its way sends nothing.
    await stopping.click({ force: true });
    release();

    const status = bar(page).getByText(
      "Kill switch on · 1 held action cancelled",
    );
    await expect(status).toBeVisible();
    await expect(status).toBeFocused();
    expect(posts).toBe(1);
    await expectWordsAndIcon(page, "Kill switch on");
    await expect(bar(page).getByText(command("kill-switch off"))).toBeVisible();
    await expect(page.getByRole("button", { name: /off/i })).toHaveCount(0);
    await expectAccessible(page);

    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("button", { name: "Copy command" }).click();
    await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      command("kill-switch off"),
    );
    expect(await cspViolations(page)).toEqual([]);
  });

  test("a tap that fails says what to do, and the bar stays off", async ({
    page,
  }) => {
    await page.goto("/");
    await expectWordsAndIcon(page, "Kill switch off");
    await page.route("**/api/kill-switch", (route) =>
      route.request().method() === "POST" ? route.abort() : route.continue(),
    );
    await stop(page).click();
    await expect(bar(page).getByRole("alert")).toHaveText(TERMINAL_ON);
    await expectWordsAndIcon(page, "Kill switch off");
    await expect(stop(page)).toBeFocused();
    await expectAccessible(page);
  });

  test("with the session gone, a tap points to the terminal", async ({
    page,
    context,
  }) => {
    await page.goto("/");
    await expectWordsAndIcon(page, "Kill switch off");
    await context.clearCookies();
    await stop(page).click();
    await expect(bar(page).getByRole("alert")).toHaveText(
      `Your session ended. Run ${command("kill-switch on")} in your terminal, then sign in again.`,
    );
    await expectWordsAndIcon(page, "Kill switch off");
  });

  test("a check that fails says so and keeps Stop everything usable", async ({
    page,
  }) => {
    await page.route("**/api/kill-switch", (route) =>
      route.request().method() === "GET" ? route.abort() : route.continue(),
    );
    await page.goto("/");
    await expectWordsAndIcon(page, "Kill switch: couldn't check");
    await expect(bar(page)).toContainText(
      "Couldn't reach Consent Layer. Check that the API is running, then try again.",
    );
    await expect(stop(page)).not.toHaveAttribute("aria-disabled");
    await expectAccessible(page);
  });

  test("a change made in the terminal shows within one poll", async ({
    page,
  }) => {
    await page.clock.install();
    await page.goto("/");
    await expectWordsAndIcon(page, "Kill switch off");
    expect((await approver("POST", "/kill-switch", { on: true })).status).toBe(
      200,
    );
    await page.clock.runFor(5_000);
    await expectWordsAndIcon(page, "Kill switch on");
    await expect(
      page.getByRole("status").filter({ hasText: "now on" }),
    ).toHaveCount(1);
    expect((await approver("POST", "/kill-switch", { on: false })).status).toBe(
      200,
    );
    await page.clock.runFor(5_000);
    await expectWordsAndIcon(page, "Kill switch off");
    await expect(stop(page)).toBeVisible();
  });

  test("Tab order: Skip to main content, then Stop everything, and Enter works", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(stop(page)).toBeVisible();
    const skip = page.getByRole("link", { name: "Skip to main content" });
    await expect(skip).not.toBeInViewport();
    await page.keyboard.press("Tab");
    await expect(skip).toBeFocused();
    await expect(skip).toBeInViewport();
    expect((await skip.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await expectAccessible(page);
    await page.keyboard.press("Tab");
    await expect(stop(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(
      bar(page).getByText("Kill switch on · Nothing was waiting"),
    ).toBeFocused();
  });

  test("Skip to main content moves focus past the top bar", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(stop(page)).toBeVisible();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("main")).toBeFocused();
    // The next Tab goes on from main, not back into the top bar.
    await page.keyboard.press("Tab");
    await expect(stop(page)).not.toBeFocused();
    await expect(
      page.getByRole("button", { name: "Sign out" }),
    ).not.toBeFocused();
  });

  test("while the first check is on its way, Stop everything is there, second in Tab order", async ({
    page,
  }) => {
    let release = () => {};
    await page.route(
      "**/api/kill-switch",
      async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        await new Promise<void>((resolve) => (release = resolve));
        await route.continue();
      },
      { times: 1 },
    );
    await page.goto("/");
    await expect(bar(page)).toHaveAttribute("aria-busy", "true");
    await expect(stop(page)).toBeVisible();
    await expect(stop(page).locator("svg")).toHaveCount(1);
    expect((await stop(page).boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await expectAccessible(page);
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("link", { name: "Skip to main content" }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(stop(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(":focus")).toHaveText(
      "Kill switch on · Nothing was waiting",
    );
    await expect(bar(page)).not.toHaveAttribute("aria-busy");
    release();
  });

  test("a check sent before a tap never undoes what the tap showed", async ({
    page,
  }) => {
    await pauseClock(page);
    await page.goto("/");
    await expectWordsAndIcon(page, "Kill switch off");
    // The next check reads "off" from the API now; its answer reaches the page after the tap.
    let read = () => {};
    const readOff = new Promise<void>((resolve) => (read = resolve));
    let release = () => {};
    await page.route(
      "**/api/kill-switch",
      async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        const response = await route.fetch();
        read();
        await new Promise<void>((resolve) => (release = resolve));
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    await page.clock.runFor(5_000);
    await readOff;
    await stop(page).click();
    await expect(page.locator(":focus")).toHaveText(
      "Kill switch on · Nothing was waiting",
    );
    const late = page.waitForResponse(
      (res) =>
        res.url().endsWith("/api/kill-switch") &&
        res.request().method() === "GET",
    );
    release();
    await late;
    // Nothing to wait for when the fix works: give the page time to (wrongly) act on it.
    await page.waitForTimeout(500);
    await expectWordsAndIcon(page, "Kill switch on");
    await expect(
      page.getByRole("status").filter({ hasText: "now off" }),
    ).toHaveCount(0);
  });

  test("a check that finds the switch on moves focus from Stop everything to the status", async ({
    page,
  }) => {
    await pauseClock(page);
    await page.goto("/");
    await expectWordsAndIcon(page, "Kill switch off");
    await stop(page).focus();
    expect((await approver("POST", "/kill-switch", { on: true })).status).toBe(
      200,
    );
    await page.clock.runFor(5_000);
    await expect(page.locator(":focus")).toHaveText("Kill switch on");
  });

  test("two taps in the same instant send one request", async ({ page }) => {
    await page.goto("/");
    await expectWordsAndIcon(page, "Kill switch off");
    let posts = 0;
    await page.route("**/api/kill-switch", (route) => {
      if (route.request().method() === "POST") posts += 1;
      return route.continue();
    });
    await stop(page).evaluate((button: HTMLElement) => {
      button.click();
      button.click();
    });
    await expect(page.locator(":focus")).toHaveText(
      "Kill switch on · Nothing was waiting",
    );
    // A second request would have left with the first: give it time to show up.
    await page.waitForTimeout(500);
    expect(posts).toBe(1);
  });

  test("reduced motion turns the press scale off", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    expect(
      await page.evaluate(() =>
        getComputedStyle(document.documentElement)
          .getPropertyValue("--press-scale")
          .trim(),
      ),
    ).toBe("1");
  });
});

/**
 * Wider glyphs than the fonts the bar was laid out with: DejaVu Sans (CI's fallback, where the
 * status once wrapped to three lines), else the monospace font. A constructed sheet, so the
 * page's CSP (no inline styles) still applies to everything else.
 */
async function forceWideFont(page: Page) {
  await page.addInitScript(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(
      '* { font-family: "DejaVu Sans", monospace !important; }',
    );
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  });
}

/** Where the compact bar's status and Stop everything sit, and whether either is wrapped or cut. */
const compactLayout = (page: Page) =>
  bar(page).evaluate((section) => {
    // Distinct tops of the glyph boxes of every text node inside `el`.
    const lines = (el: Element) => {
      const tops = new Set<number>();
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects())
          if (rect.width > 0) tops.add(Math.round(rect.top));
      }
      return tops.size;
    };
    const status = section.querySelector("strong")!;
    const button = section.querySelector("button")!;
    const box = section.getBoundingClientRect();
    const s = status.getBoundingClientRect();
    const b = button.getBoundingClientRect();
    const style = getComputedStyle(section);
    const inner =
      section.clientWidth -
      parseFloat(style.paddingLeft) -
      parseFloat(style.paddingRight);
    return {
      height: Math.round(box.height),
      statusLines: lines(status),
      stopLines: lines(button),
      // Cut by its own box or by the bar's edge.
      statusCut:
        status.scrollWidth > status.clientWidth || s.right > box.right - 1,
      stopCut: button.scrollWidth > button.clientWidth || b.right > box.right,
      stopHeight: b.height,
      sideBySide: Math.abs(s.top + s.height / 2 - (b.top + b.height / 2)) <= 4,
      stopUnder: b.top >= s.bottom,
      stopFullWidth: b.width >= inner - 1,
    };
  });

// Two rows: 24 px status, 12 px gap, 44 px button, 8 px padding above and below, 1 px borders.
const TWO_ROWS_PX = 98;

for (const width of [390, 320]) {
  test.describe(`signed in, at phone width (${width} px)`, () => {
    test.use({ storageState: SESSION, viewport: { width, height: 844 } });

    test.beforeAll(({ browser }) => saveSignedInSession(browser, SESSION));

    test.beforeEach(async () => {
      expect(
        (await approver("POST", "/kill-switch", { on: false })).status,
      ).toBe(200);
    });

    for (const wide of [false, true]) {
      test(`the bar is compact${wide ? " with a wide font" : ""}: the whole status, then Stop everything beside or under it, second in Tab order`, async ({
        page,
      }) => {
        if (wide) await forceWideFont(page);
        await page.goto("/");
        await expectWordsAndIcon(page, "Kill switch off");
        const at = `at ${width} px${wide ? " with a wide font" : ""}`;
        const layout = await compactLayout(page);
        expect(
          layout.statusLines,
          `"Kill switch off" wraps onto ${layout.statusLines} lines ${at}`,
        ).toBe(1);
        expect(
          layout.stopLines,
          `"Stop everything" wraps onto ${layout.stopLines} lines ${at}`,
        ).toBe(1);
        expect(layout.statusCut, `"Kill switch off" is cut ${at}`).toBe(false);
        expect(layout.stopCut, `"Stop everything" is cut ${at}`).toBe(false);
        expect(layout.stopHeight).toBeGreaterThanOrEqual(44);
        if (layout.sideBySide) {
          expect(
            layout.height,
            `one row, but the bar is ${layout.height} px tall ${at} (limit 64)`,
          ).toBeLessThanOrEqual(64);
        } else {
          expect(
            layout.stopUnder,
            `"Stop everything" is neither beside nor under the status ${at}`,
          ).toBe(true);
          expect(
            layout.stopFullWidth,
            `"Stop everything" is under the status but not full width ${at}`,
          ).toBe(true);
          expect(
            layout.height,
            `two rows, but the bar is ${layout.height} px tall ${at} (limit ${TWO_ROWS_PX})`,
          ).toBeLessThanOrEqual(TWO_ROWS_PX);
        }
        // The wide font must not fit on one row, or the two-row layout would go untested.
        if (wide)
          expect(
            layout.sideBySide,
            `status and "Stop everything" share a row ${at}: the wide font did not apply`,
          ).toBe(false);
        // Screen readers get the whole status, and the note hidden from sight.
        await expect(bar(page)).toMatchAriaSnapshot(`
          - paragraph:
            - strong: Kill switch off
          - paragraph: Stop everything blocks every agent action and cancels what is waiting.
        `);
        await expectAccessible(page);
        await page.keyboard.press("Tab");
        await expect(
          page.getByRole("link", { name: "Skip to main content" }),
        ).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(stop(page)).toBeFocused();
        await page.keyboard.press("Enter");
        // On, there is room: what it did and the command to turn it off show in full.
        await expect(
          bar(page).getByText(/Agents can't run anything/),
        ).toBeVisible();
        await expect(
          bar(page).getByText(command("kill-switch off"), { exact: true }),
        ).toBeVisible();
      });
    }
  });
}

test.describe("signed in, at phone width, the check failing", () => {
  test.use({ storageState: SESSION, viewport: { width: 390, height: 844 } });

  test.beforeAll(({ browser }) => saveSignedInSession(browser, SESSION));

  test("the bar keeps its full layout, and Stop everything fits inside its border", async ({
    page,
  }) => {
    await page.route("**/api/kill-switch", (route) =>
      route.request().method() === "GET" ? route.abort() : route.continue(),
    );
    await page.goto("/");
    await expectWordsAndIcon(page, "Kill switch: couldn't check");
    expect(
      await stop(page).evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.scrollHeight <= el.clientHeight,
      ),
    ).toBe(true);
    const box = (await bar(page).boundingBox())!;
    const button = (await stop(page).boundingBox())!;
    expect(button.x + button.width).toBeLessThanOrEqual(box.x + box.width);
    expect(button.height).toBeGreaterThanOrEqual(44);
  });
});

test("Sign out ends the session and says so", async ({ page }) => {
  await virtualAuthenticator(page);
  await enrolAndActivate(page);
  await signIn(page);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(
    page.getByRole("status").filter({ hasText: "Signed out." }),
  ).toBeVisible();
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in$/);
});
