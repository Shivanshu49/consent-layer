import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import {
  approver,
  cspViolations,
  enrolAndActivate,
  expectAccessible,
  proposeHeld,
  signIn,
  test,
  virtualAuthenticator,
} from "./helpers";

const SESSION = join(
  tmpdir(),
  `consent-e2e-session-${process.env.E2E_WEB_PORT}.json`,
);
const bar = (page: Page) => page.getByRole("region", { name: "Kill switch" });
const stop = (page: Page) =>
  page.getByRole("button", { name: "Stop everything" });
const TERMINAL_ON =
  "Couldn't turn the kill switch on. Try again, or run pnpm consent:kill-switch on in your terminal.";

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

  test.beforeAll(async ({ browser }) => {
    // test.use() above applies here too: start from no session, explicitly.
    const context = await browser.newContext({
      storageState: { cookies: [], origins: [] },
    });
    const page = await context.newPage();
    await virtualAuthenticator(page);
    await enrolAndActivate(page);
    await signIn(page);
    await context.storageState({ path: SESSION });
    await context.close();
  });

  test.beforeEach(async () => {
    expect((await approver("POST", "/kill-switch", { on: false })).status).toBe(
      200,
    );
  });

  test("one tap stops everything, and turning it off is left to the terminal", async ({
    page,
    context,
  }) => {
    await proposeHeld();
    await page.goto("/");
    await expect(
      page.getByRole("heading", { name: "Approvals" }),
    ).toBeVisible();
    await expect(
      page.getByText(
        "To see and approve waiting actions, run pnpm consent:approve in your terminal.",
      ),
    ).toBeVisible();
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
    await expect(
      bar(page).getByText("pnpm consent:kill-switch off"),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: /off/i })).toHaveCount(0);
    await expectAccessible(page);

    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("button", { name: "Copy command" }).click();
    await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      "pnpm consent:kill-switch off",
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
      "Your session ended. Run pnpm consent:kill-switch on in your terminal, then sign in again.",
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
