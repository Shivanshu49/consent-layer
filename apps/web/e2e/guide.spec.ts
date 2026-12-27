import { expect, test } from "@playwright/test";
import { expectAccessible } from "./helpers";

const guide = new URL("../../../docs/site/index.html", import.meta.url).href;

test.use({ channel: "chromium" });

test("the local guide plays the demo on request and keeps the commands on the page", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(guide, { waitUntil: "networkidle" });
  expect(errors).toEqual([]);
  const video = page.locator("video");
  await expect(video).not.toHaveAttribute("src");
  await expectAccessible(page);
  await page.getByRole("link", { name: /Watch demo/ }).click();
  await expect(video).toBeVisible();
  await expect(video).toBeFocused();
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0);
  await expect(page.locator("#demo pre code")).toContainText("pnpm demo");
  await expect(page.locator("#quickstart pre code").first()).toHaveText(
    "cd ~\nnpx consent-layer up",
  );
});

test("the mobile guide selects the commands when the clipboard is unavailable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined });
  });
  await page.goto(guide, { waitUntil: "networkidle" });
  await page.getByRole("link", { name: "Watch the demo" }).click();
  const demo = page.locator("#demo");
  await demo.getByRole("button", { name: /Copy/ }).click();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
    await demo.locator("pre code").textContent(),
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
});
