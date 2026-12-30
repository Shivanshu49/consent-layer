import { createHash } from "node:crypto";
import { expect } from "@playwright/test";
import { fromBase32, totp } from "../../api/src/totp";
import {
  approver,
  cspViolations,
  enrolAndActivate,
  enrolmentLink,
  expectAccessible,
  test,
  virtualAuthenticator,
  command,
} from "./helpers";

const ADDED =
  "Go back to your terminal and type activate to turn it on. You have 10 minutes. Then sign in here.";
const USED = `This link was used or has expired. Run ${command("enroll")} for a new one.`;
const LINUX =
  "On Linux, the browser needs a passkey manager, such as Bitwarden, or Google Password Manager signed in to Chrome. Without one, Chrome asks only for a security key.";
const NOT_ACTIVE = `This passkey is not active yet: answer the question in the terminal where you ran ${command("enroll")}, then sign in.`;

test("an enrolment link's code leaves the address bar at once, and is spent only by the press", async ({
  page,
  context,
}) => {
  const { url } = await enrolmentLink();
  await page.goto(url);
  await expect(page).toHaveURL(/\/enroll$/);
  expect(await page.evaluate(() => location.hash)).toBe("");
  await expect(page.getByRole("button", { name: "Add passkey" })).toBeVisible();
  await expect(page.getByText(LINUX)).toBeVisible();
  await expectAccessible(page);

  // A second tab opened on the same link (a preview, a reload) before the first one pressed.
  const second = await context.newPage();
  await virtualAuthenticator(second);
  await second.goto(url);
  await second.getByRole("button", { name: "Add passkey" }).click();
  const added = second.getByRole("heading", { name: "Passkey added" });
  await expect(added).toBeVisible();
  await expect(added).toBeFocused();
  await expect(second.getByText(ADDED)).toBeVisible();
  await expectAccessible(second);
  expect(await cspViolations(second)).toEqual([]);

  // The first tab's press now finds the code spent.
  await virtualAuthenticator(page);
  await page.getByRole("button", { name: "Add passkey" }).click();
  const used = page
    .getByRole("main")
    .getByRole("alert")
    .filter({ hasText: USED });
  await expect(used).toBeVisible();
  await expect(used).toBeFocused();
  await expect(page.getByRole("button", { name: "Add passkey" })).toHaveCount(
    0,
  );
  await expectAccessible(page);
  expect(await cspViolations(page)).toEqual([]);
});

test("/enroll without a whole code says how to get one", async ({ page }) => {
  await page.goto("/enroll");
  await expect(
    page.getByText(
      `To add a passkey, run ${command("enroll")} in your terminal and open the link it shows.`,
    ),
  ).toBeVisible();
  await expectAccessible(page);
  await page.goto("/enroll#tooshort");
  await expect(page).toHaveURL(/\/enroll$/);
  await expect(
    page.getByText(
      `This link is incomplete. Copy the whole link from your terminal and open it again, or run ${command("enroll")} for a new one.`,
    ),
  ).toBeVisible();
  await expect(page.getByRole("button")).toHaveCount(0);
  await expectAccessible(page);
  // A whole link pasted into the same tab (only the hash changes, no reload) is read too.
  const { url } = await enrolmentLink();
  await page.goto(url);
  await expect(page).toHaveURL(/\/enroll$/);
  await expect(page.getByRole("button", { name: "Add passkey" })).toBeVisible();
  expect(await cspViolations(page)).toEqual([]);
});

test("a pasted link adds a passkey, and the browser's history never sees the code", async ({
  page,
}) => {
  await virtualAuthenticator(page);
  await page.goto("/enroll");
  const field = page.getByLabel("Link or code");
  const add = page.getByRole("button", { name: "Add passkey" });
  await field.fill("half a code");
  await add.click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(
    "This is not a whole code. Copy the link from your terminal again.",
  );
  await expectAccessible(page);
  const { url } = await enrolmentLink();
  await field.fill(` ${url} `);
  await field.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Passkey added" }),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/enroll$/);
  expect(await cspViolations(page)).toEqual([]);
});

test("a password with a code from an authenticator app signs in", async ({
  page,
}) => {
  const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  const code = (step: number) => totp(fromBase32(secret), step);
  const step = Math.floor(Date.now() / 30_000);
  const set = await approver("POST", "/password", {
    password_sha256: createHash("sha256").update("e2e password").digest("hex"),
    totp_secret: secret,
    code: code(step - 1),
  });
  expect(set.status).toBe(200);
  try {
    await page.goto("/sign-in");
    await page.getByText("Use a password instead").click();
    await page.getByLabel("Password", { exact: true }).fill("e2e password");
    await page.getByLabel("Code", { exact: true }).fill("000 00x");
    const button = page.getByRole("button", {
      name: "Sign in with the password",
    });
    await button.click();
    await expect(
      page.getByText("The password or the code is wrong."),
    ).toBeVisible();
    await expect(button).toBeFocused();
    await expectAccessible(page);
    // The code after the one that set it, and the next one if a half minute ended since.
    await page
      .getByLabel("Code", { exact: true })
      .fill(code(Math.floor(Date.now() / 30_000)));
    await button.click();
    await expect(page).toHaveURL(/:\d+\/$/);
    await expect(page.getByRole("link", { name: "Timeline" })).toBeVisible();
    expect(await cspViolations(page)).toEqual([]);
  } finally {
    await approver("POST", "/passkeys/password/revoke");
  }
});

test("sign-in works only once the terminal has activated the passkey", async ({
  page,
}) => {
  await virtualAuthenticator(page);
  const { id, url } = await enrolmentLink();
  await page.goto(url);
  await page.getByRole("button", { name: "Add passkey" }).click();
  await expect(
    page.getByRole("heading", { name: "Passkey added" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Go to sign-in" }).click();

  const button = page.getByRole("button", { name: "Sign in with a passkey" });
  await button.click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(
    NOT_ACTIVE,
  );
  await expect(button).toBeFocused();
  await expectAccessible(page);

  expect((await approver("POST", `/enrollments/${id}/activate`)).status).toBe(
    200,
  );
  await button.click();
  await expect(page).toHaveURL(/:\d+\/$/);
  // Nobody started a team: nothing about one.
  const pages = page.getByRole("navigation", { name: "Pages" });
  await expect(pages.getByRole("link")).toHaveText([
    "Inbox",
    "Timeline",
    "Rules",
  ]);
  // Signed in already: the sign-in page sends you on.
  await page.goto("/sign-in");
  await expect(page).toHaveURL(/:\d+\/$/);
  expect(await cspViolations(page)).toEqual([]);
});

test("a cancelled passkey says so, and focus stays on the button", async ({
  page,
}) => {
  const authenticator = await virtualAuthenticator(page);
  await enrolAndActivate(page);
  await authenticator.setVerified(false);
  await page.goto("/sign-in");
  const button = page.getByRole("button", { name: "Sign in with a passkey" });
  await button.click();
  // A cancel and "no passkey for this address" look the same to the page.
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(
    `No passkey was used. If you don't have one for this address yet, run ${command("enroll")}.`,
  );
  // Under it, the browser's own reason, for whoever is debugging.
  await expect(page.getByText(/^NotAllowedError: \S/)).toBeVisible();
  await expect(button).toBeFocused();
  await expect(button).not.toHaveAttribute("aria-busy");
  await expectAccessible(page);
});

test("a cancelled passkey on /enroll says so, with the browser's reason under it", async ({
  page,
}) => {
  const authenticator = await virtualAuthenticator(page);
  await authenticator.setVerified(false);
  const { url } = await enrolmentLink();
  await page.goto(url);
  await page.getByRole("button", { name: "Add passkey" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(
    "Cancelled or timed out. Try again.",
  );
  await expect(page.getByText(/^NotAllowedError: \S/)).toBeVisible();
  await expectAccessible(page);
});

test("while the passkey is checked the button says so, and a second press sends nothing", async ({
  page,
}) => {
  await virtualAuthenticator(page);
  await enrolAndActivate(page);
  await page.goto("/sign-in");
  let release: () => void = () => undefined;
  let verifies = 0;
  await page.route(
    "**/api/auth/passkey/verify-authentication",
    async (route) => {
      verifies += 1;
      await new Promise<void>((resolve) => (release = resolve));
      await route.continue();
    },
  );
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  const waiting = page.getByRole("button", {
    name: "Waiting for your passkey…",
  });
  await expect(waiting).toHaveAttribute("aria-busy", "true");
  await expect(waiting).toHaveAttribute("aria-disabled", "true");
  await expect(waiting).toBeFocused();
  await expectAccessible(page);
  // A person can still tap it; only the page ignores the tap.
  await waiting.click({ force: true });
  expect(verifies).toBe(1);
  release();
  await expect(page).toHaveURL(/:\d+\/$/);
  expect(verifies).toBe(1);
});

test("an API error shows as plain text, capped at 300 characters", async ({
  page,
}) => {
  const html = '<img src=x onerror="window.hacked=1"><b>bold</b>';
  await page.route(
    "**/api/auth/passkey/generate-authenticate-options",
    (route) =>
      route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({
          message: html + "y".repeat(5_000),
          code: "SOME_CODE",
        }),
      }),
  );
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  const alert = page.getByRole("main").getByRole("alert");
  await expect(alert).toContainText(html);
  const text = (await alert.textContent()) ?? "";
  expect(text).toHaveLength(300);
  expect(text.endsWith("y…")).toBe(true);
  await expect(page.getByText("API refused: SOME_CODE")).toBeVisible();
  // Text, not markup: nothing was parsed or run.
  expect(await alert.evaluate((el) => el.childElementCount)).toBe(0);
  expect(await page.evaluate(() => "hacked" in window)).toBe(false);
  expect(await cspViolations(page)).toEqual([]);
});

test("the app installs: a manifest with its icons, all served by the app", async ({
  request,
}) => {
  const res = await request.get("/manifest.webmanifest");
  expect(res.status()).toBe(200);
  const manifest = (await res.json()) as {
    name: string;
    display: string;
    icons: { src: string; sizes: string }[];
  };
  expect(manifest).toMatchObject({
    name: "Consent Layer",
    display: "standalone",
  });
  expect(manifest.icons.map((i) => i.sizes)).toEqual(["192x192", "512x512"]);
  for (const icon of manifest.icons) {
    const png = await request.get(icon.src);
    expect(png.status(), icon.src).toBe(200);
    expect(png.headers()["content-type"]).toBe("image/png");
  }
});

test("the login of your organisation: its button, and what a failure says", async ({
  page,
}) => {
  await page.goto("/sign-in");
  const button = page.getByRole("button", {
    name: "Sign in with Example Login",
  });
  await expect(button).toBeVisible();
  await expectAccessible(page);
  await button.click();
  const alert = page.getByRole("alert").filter({ hasText: /./ });
  await expect(alert).toContainText("Example Login does not answer");
  await expect(button).toBeEnabled();
  // The way back, through the app: the API sends the browser to our own page.
  for (const [address, says] of [
    ["/api/auth/sso/callback?code=1&state=2", "did not work"],
    ["/sign-in?sso=unknown", "Nobody in this team has the account"],
    ["/sign-in?sso=<b>x</b>", "did not work"],
  ] as const) {
    await page.goto(address);
    await expect(alert).toContainText(says);
    await expect(page).toHaveURL(/\/sign-in$/);
  }
  expect(await page.context().cookies()).toEqual([]);
});
