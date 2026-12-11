import { expect, type Page } from "@playwright/test";
import {
  approver,
  blockNotifications,
  clearHeld,
  enrolAndActivate,
  enrolmentLink,
  fakePush,
  pairPhone,
  phoneLink,
  proposeHeld,
  proposeStaged,
  reportResult,
  signIn,
  test,
  ulid,
  virtualAuthenticator,
} from "./helpers";

// Every state of every screen, for review: light and dark, phone and desktop width, with and
// without reduced motion. Runs only with SCREENSHOT_DIR set (a folder outside the repo):
//   SCREENSHOT_DIR=/tmp/shots pnpm test:e2e -- screenshots
const DIR = process.env.SCREENSHOT_DIR;
test.skip(!DIR, "set SCREENSHOT_DIR to take screenshots");
// Chromium's new headless mode, as push.spec.ts: the default headless shell reports notifications
// as denied, so the notifications switch could not be shown on or off.
test.use({ channel: "chromium" });
test.describe.configure({ timeout: 180_000 });

const SIZES = {
  mobile: { width: 390, height: 844 },
  desktop: { width: 1280, height: 800 },
} as const;

async function shoot(page: Page, name: string) {
  await page.mouse.move(0, 0);
  for (const reducedMotion of ["no-preference", "reduce"] as const)
    for (const [size, viewport] of Object.entries(SIZES))
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize(viewport);
        await page.emulateMedia({ colorScheme, reducedMotion });
        await page.evaluate(() =>
          Promise.all(document.getAnimations().map((a) => a.finished)),
        );
        const motion = reducedMotion === "reduce" ? "-reduced-motion" : "";
        await page.screenshot({
          path: `${DIR}/${name}-${size}-${colorScheme}${motion}.png`,
        });
      }
  await page.emulateMedia({ colorScheme: null, reducedMotion: null });
}

/** Holds matching requests until the returned function is called: the pending state. */
async function hold(page: Page, pattern: string, method = "POST") {
  let release = () => {};
  await page.route(pattern, async (route) => {
    if (route.request().method() !== method) return route.continue();
    await new Promise<void>((resolve) => (release = resolve));
    await route.continue().catch(() => undefined);
  });
  return () => release();
}

const alert = (page: Page, text: string) =>
  page.getByRole("alert").filter({ hasText: text }).waitFor();

test("sign-in", async ({ page }) => {
  const auth = await virtualAuthenticator(page);
  await enrolAndActivate(page);
  await page.goto("/sign-in");
  await shoot(page, "sign-in-idle");

  await auth.setVerified(false);
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await alert(page, "No passkey was used");
  await shoot(page, "sign-in-error");

  await auth.setVerified(true);
  const release = await hold(page, "**/api/auth/passkey/verify-authentication");
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await page
    .getByRole("button", { name: "Waiting for your passkey…" })
    .waitFor();
  await shoot(page, "sign-in-pending");
  release();

  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByText("Signed out.").waitFor();
  await shoot(page, "sign-in-signed-out");
});

test("enrolment", async ({ page, context }) => {
  await page.goto("/enroll");
  await shoot(page, "enroll-no-code");
  await page.goto("/enroll#short");
  await shoot(page, "enroll-incomplete-code");

  // The server's HTML alone, before the page's script runs.
  const loading = await context.newPage();
  await loading.route("**/_next/static/chunks/*.js", (route) => route.abort());
  await loading.goto("/enroll");
  await shoot(loading, "enroll-loading");
  await loading.close();

  const auth = await virtualAuthenticator(page);
  const { url } = await enrolmentLink();
  await page.goto(url);
  await shoot(page, "enroll-idle");

  await auth.setVerified(false);
  await page.getByRole("button", { name: "Add passkey" }).click();
  await alert(page, "Cancelled");
  await shoot(page, "enroll-error");

  await auth.setVerified(true);
  const release = await hold(page, "**/api/auth/passkey/verify-registration");
  await page.getByRole("button", { name: "Add passkey" }).click();
  await page
    .getByRole("button", { name: "Waiting for your passkey…" })
    .waitFor();
  await shoot(page, "enroll-pending");
  release();
  await page.getByRole("heading", { name: "Passkey added" }).waitFor();
  await shoot(page, "enroll-success");

  await page.goto(url);
  await page.getByRole("button", { name: "Add passkey" }).click();
  await alert(page, "This link was used or has expired");
  await shoot(page, "enroll-used-link");
});

/** As iOS Safari (a tab: false) or the Home Screen app (true) report themselves. */
const asIos = (page: Page, standalone: boolean) =>
  page.addInitScript((value) => {
    Object.defineProperty(Navigator.prototype, "standalone", {
      configurable: true,
      get: () => value,
    });
  }, standalone);

test("phone pairing", async ({ page, context }) => {
  await page.goto("/pair");
  await shoot(page, "pair-no-link");
  await page.goto("/pair#short");
  await shoot(page, "pair-incomplete-link");

  const loading = await context.newPage();
  await loading.route("**/_next/static/chunks/*.js", (route) => route.abort());
  await loading.goto("/pair");
  await shoot(loading, "pair-loading");
  await loading.close();

  const auth = await virtualAuthenticator(page);
  const { url } = await phoneLink();
  await page.goto(url);
  await shoot(page, "pair-idle");

  await auth.setVerified(false);
  await page.getByRole("button", { name: "Pair this phone" }).click();
  await alert(page, "Cancelled");
  await shoot(page, "pair-error");

  await auth.setVerified(true);
  const release = await hold(page, "**/api/auth/passkey/verify-registration");
  await page.getByRole("button", { name: "Pair this phone" }).click();
  await page
    .getByRole("button", { name: "Waiting for your passkey…" })
    .waitFor();
  await shoot(page, "pair-pending");
  release();
  await page
    .getByRole("heading", { name: "Type this code in your terminal" })
    .waitFor();
  await shoot(page, "pair-code");

  // Signing in before the terminal has the code: the API says what to do.
  await page.getByRole("button", { name: "Sign in" }).click();
  await alert(page, "not active yet");
  await shoot(page, "pair-code-not-active");

  await page.goto(url);
  await page.getByRole("button", { name: "Pair this phone" }).click();
  await alert(page, "This link was used or has expired");
  await shoot(page, "pair-used-link");

  const desktop = await enrolmentLink();
  await page.goto(desktop.url.replace("/enroll#", "/pair#"));
  await page.getByRole("button", { name: "Pair this phone" }).click();
  await alert(page, "This link adds a passkey on a computer");
  await shoot(page, "pair-computer-link");

  const phone = await phoneLink();
  await page.goto(phone.url.replace("/pair#", "/enroll#"));
  await page.getByRole("button", { name: "Add passkey" }).click();
  await alert(page, "This is a phone pairing link");
  await shoot(page, "enroll-phone-link");

  const safari = await context.newPage();
  await asIos(safari, false);
  await safari.goto((await phoneLink()).url);
  await shoot(safari, "pair-ios-safari-tab");
  await context.grantPermissions(["clipboard-write"]);
  await safari.getByRole("button", { name: "Copy link" }).click();
  await safari.getByRole("button", { name: "Link copied" }).waitFor();
  await shoot(safari, "pair-ios-link-copied");
  await safari.goto((await phoneLink()).url);
  await safari.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: () => Promise.reject(new Error("refused")) },
    }),
  );
  await safari.getByRole("button", { name: "Copy link" }).click();
  await alert(safari, "Couldn't copy the link");
  await shoot(safari, "pair-ios-copy-failed");
  await safari.close();

  const app = await context.newPage();
  await asIos(app, true);
  await virtualAuthenticator(app);
  await app.goto("/pair");
  await shoot(app, "pair-home-screen-paste");
  await app.getByLabel("Pairing link").fill("https://example.com/");
  await app.getByRole("button", { name: "Pair this phone" }).click();
  await alert(app, "This isn't a pairing link");
  await shoot(app, "pair-home-screen-not-a-link");
  await app.close();

  const privateTab = await context.newPage();
  await privateTab.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", { get: () => undefined });
  });
  await privateTab.goto((await phoneLink()).url);
  await privateTab.getByRole("button", { name: "Pair this phone" }).click();
  await alert(privateTab, "can't keep the phone's key");
  await shoot(privateTab, "pair-no-storage");
  await privateTab.close();
});

test("signed-in shell and kill switch", async ({ page, context }) => {
  await approver("POST", "/kill-switch", { on: false });
  await virtualAuthenticator(page);
  await enrolAndActivate(page);
  await signIn(page);

  // Checking the session, then checking the kill switch: both never answer.
  const session = await context.newPage();
  await session.route("**/api/auth/get-session", () => undefined);
  await session.goto("/");
  await shoot(session, "shell-loading-session");
  await session.close();
  const checking = await context.newPage();
  await checking.route("**/api/kill-switch", () => undefined);
  await checking.goto("/");
  await checking.getByRole("heading", { name: "Inbox" }).waitFor();
  await shoot(checking, "shell-loading-kill-switch");
  await checking.close();

  const broken = await context.newPage();
  await broken.route("**/api/kill-switch", (route) =>
    route.request().method() === "GET" ? route.abort() : route.continue(),
  );
  await broken.goto("/");
  await broken.getByText("Kill switch: couldn't check").waitFor();
  await shoot(broken, "shell-error-couldnt-check");
  await broken.close();

  await page.goto("/");
  await page.getByText("Kill switch off").waitFor();
  await shoot(page, "shell-off");
  await page.keyboard.press("Tab");
  await shoot(page, "shell-skip-link-focused");

  await page.route("**/api/kill-switch", (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue(),
  );
  await page.getByRole("button", { name: "Stop everything" }).click();
  await alert(page, "Couldn't turn the kill switch on");
  await shoot(page, "shell-error-tap-failed");
  await page.unroute("**/api/kill-switch");

  await page.reload();
  await page.route("**/api/kill-switch", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 401, json: { message: "Unauthorized" } })
      : route.continue(),
  );
  await page.getByRole("button", { name: "Stop everything" }).click();
  await alert(page, "Your session ended");
  await shoot(page, "shell-session-ended");
  await page.unroute("**/api/kill-switch");

  await proposeHeld();
  await proposeHeld();
  await page.reload();
  const release = await hold(page, "**/api/kill-switch");
  await page.getByRole("button", { name: "Stop everything" }).click();
  await page.getByRole("button", { name: "Stopping…" }).waitFor();
  await shoot(page, "shell-pending");
  release();
  await page.getByText("Kill switch on · 2 held actions cancelled").waitFor();
  await shoot(page, "shell-on");
});

test("inbox", async ({ page }) => {
  await clearHeld();
  await virtualAuthenticator(page);
  await enrolAndActivate(page);
  await signIn(page);
  await page.getByText("Nothing needs you.").waitFor();
  await shoot(page, "inbox-empty");

  const older = await proposeHeld();
  await proposeHeld({
    preview: ["to", "subject"],
    params: {
      to: `bob@p${String.fromCharCode(0x430)}ypal.com`,
      subject: "Invoices for March",
    },
  });
  await page.reload();
  await page.getByText(older).waitFor();
  await shoot(page, "inbox-card");
  await page.getByText("Why am I asked?").click();
  await shoot(page, "inbox-why-open");

  const release = await hold(page, `**/api/actions/${older}/deny`);
  await page.getByRole("button", { name: "Deny" }).click();
  await page.getByRole("button", { name: "Denying…" }).waitFor();
  await shoot(page, "inbox-denying");
  release();
  await page.getByText("mail.send denied. Nothing was sent.").first().waitFor();
  await shoot(page, "inbox-denied-look-alike");

  await clearHeld();
  await proposeHeld({
    risk: 2,
    provenance: "untrusted_content",
    provenance_detail: "copies an address from a tool result (mail.read)",
  });
  await page.reload();
  await page.getByText("Content the agent read asked for this").waitFor();
  await shoot(page, "inbox-untrusted");

  await page.route(
    (url) => url.pathname === "/api/actions",
    (route) =>
      route.fulfill({ status: 401, json: { message: "Unauthorized" } }),
  );
  await page.reload();
  await alert(page, "Couldn't load waiting actions");
  await shoot(page, "inbox-error");
});

test("timeline", async ({ page }) => {
  await clearHeld();
  // First: it confirms this run's gateway, which lifts its rate limit.
  const cancelMe = await proposeStaged({ agent: "research-agent" });
  const denied = await proposeHeld({ agent: "mail-agent" });
  expect((await approver("POST", `/actions/${denied}/deny`)).status).toBe(200);
  await proposeHeld({ agent: "mail-agent" });
  await proposeStaged({ agent: "research-agent" });
  await virtualAuthenticator(page);
  await enrolAndActivate(page);
  await signIn(page);
  await page.goto("/timeline");
  const rows = page
    .getByRole("list", { name: "Actions" })
    .getByRole("listitem");
  await rows.first().waitFor();
  await shoot(page, "timeline-list");

  await rows.first().getByText("Details").click();
  await shoot(page, "timeline-details-open");
  await rows.first().getByText("Details").click();

  const row = rows.filter({ hasText: "research-agent" }).last();
  const release = await hold(page, `**/api/actions/${cancelMe.id}/cancel`);
  await row.getByRole("button", { name: /^Cancel/ }).click();
  await row.getByRole("button", { name: "Cancelling…" }).waitFor();
  await shoot(page, "timeline-cancelling");
  release();
  await row.getByText("Cancelled before it ran.").waitFor();
  await shoot(page, "timeline-cancelled");

  await page.getByRole("button", { name: "Verify audit log" }).click();
  await page.getByText(/^Audit log intact/).waitFor();
  await shoot(page, "timeline-verify-ok");

  await page.route("**/api/audit/verify", (route) =>
    route.fulfill({
      json: {
        valid: false,
        events: 40,
        head: null,
        checkpoints: 0,
        first_broken: {
          seq: 7,
          id: null,
          problem: "hash does not match the event's content (edited)",
        },
        problems: Array.from(
          { length: 23 },
          (_, i) =>
            `checkpoint at event ${(i + 1) * 100} is missing (truncation)`,
        ),
        warnings: [],
      },
    }),
  );
  await page.getByRole("button", { name: "Verify audit log" }).click();
  await alert(page, "The audit log failed its check.");
  await shoot(page, "timeline-verify-failed");

  await page.unroute("**/api/audit/verify");
  await page.route(
    (url) => url.pathname === "/api/agents",
    (route) =>
      route.fulfill({
        json: { agents: ["mail-agent", "research-agent"], truncated: true },
      }),
  );
  await page.reload();
  await page.getByText("More agents exist.").waitFor();
  await page.getByLabel("Agent").selectOption({ label: "mail-agent" });
  await rows.first().waitFor();
  await shoot(page, "timeline-filtered-cut");
});

test("inbox expired", async ({ page }) => {
  await clearHeld();
  await virtualAuthenticator(page);
  await enrolAndActivate(page);
  await signIn(page);
  await page.clock.install();
  const id = await proposeHeld();
  await page.goto("/");
  await page.getByText("Expires in").waitFor();
  await page.clock.fastForward(3_600_000 + 1_000);
  await page.getByText("Approval window closed.").waitFor();
  await shoot(page, "inbox-window-closed");

  // What a read that shows it expired looks like.
  const body = (await approver("GET", `/actions/${id}`)).body as object;
  await page.route(
    (url) => url.pathname === "/api/actions",
    (route) => route.fulfill({ json: [] }),
  );
  await page.route(`**/api/actions/${id}`, (route) =>
    route.fulfill({
      json: {
        ...body,
        status: "expired",
        status_reason: "no answer before the approval window closed",
      },
    }),
  );
  // A read may still be on its way, with the next poll not yet scheduled: advance until it shows.
  await expect(async () => {
    await page.clock.runFor(5_000);
    // On the card (the live region says it too).
    await page
      .getByRole("article")
      .getByText("Expired. Nothing was run.")
      .waitFor({ timeout: 1_000 });
  }).toPass();
  await shoot(page, "inbox-expired");
});

test("phone approval", async ({ page }) => {
  await clearHeld();
  const auth = await virtualAuthenticator(page);
  await pairPhone(page);
  const lines = () => page.getByText("Parameters (all of them").waitFor();
  const id = await proposeHeld({
    risk: 2,
    params: {
      to: `bob@p${String.fromCharCode(0x430)}ypal.com`,
      subject: "Invoices for March",
      body: "Hi Bob,\nthe invoices are attached.\n\nThanks",
      note: "x".repeat(600),
    },
  });
  await page.goto("/");
  await page.getByRole("link", { name: "Review and approve" }).waitFor();
  await shoot(page, "inbox-phone");

  await page.goto(`/approvals/${id}`);
  await lines();
  await shoot(page, "approval");
  await page.getByRole("button", { name: "Show everything" }).click();
  await shoot(page, "approval-full");
  await auth.setVerified(false);
  await page.getByRole("button", { name: "Approve" }).click();
  await alert(page, "Cancelled or timed out");
  await shoot(page, "approval-cancelled");
  await auth.setVerified(true);
  const release = await hold(page, `**/api/actions/${id}/approve`);
  await page.getByRole("button", { name: "Approve" }).click();
  await page
    .getByRole("button", { name: "Waiting for your passkey…" })
    .waitFor();
  await shoot(page, "approval-approving");
  release();
  await page.getByText("Approved. Running…").first().waitFor();
  await shoot(page, "approval-approved");
  await reportResult(id, "done");
  await page.getByText("Done.", { exact: true }).first().waitFor();
  await shoot(page, "approval-done");

  const untrusted = await proposeHeld({
    risk: 2,
    provenance: "untrusted_content",
    provenance_detail: "copies an address from a tool result (mail.read)",
  });
  await page.goto(`/approvals/${untrusted}`);
  await lines();
  await shoot(page, "approval-untrusted");
  await page.getByRole("button", { name: "Deny" }).click();
  await page.getByText("mail.send denied. Nothing was sent.").first().waitFor();
  await shoot(page, "approval-denied");
  await page.reload();
  await page.getByText("No longer waiting.").waitFor();
  await shoot(page, "approval-no-longer-waiting");

  await page.goto("/approvals/not-an-id");
  await page.getByText("This link isn't a Consent Layer action.").waitFor();
  await shoot(page, "approval-not-an-action");

  const third = await proposeHeld({ risk: 2 });
  await page.clock.install({ time: new Date(Date.now() + 180_000) });
  await page.goto(`/approvals/${third}`);
  await alert(page, "Your phone's clock is more than 2 minutes off");
  await shoot(page, "approval-clock");
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const gone = indexedDB.deleteDatabase("consent-layer");
        gone.onsuccess = gone.onerror = gone.onblocked = () => resolve();
      }),
  );
  await page.reload();
  await page.getByRole("heading", { name: "Re-pair this phone" }).waitFor();
  await shoot(page, "approval-repair");
});

test("the notifications switch", async ({ page, context }) => {
  // One action waiting: the prompt sits above its card, the "on" line below the list.
  await clearHeld();
  await proposeHeld({});
  await context.grantPermissions(["notifications"]);
  await virtualAuthenticator(page);
  const { passkeyId } = await pairPhone(page);
  const promptText = (p: Page, text: string) =>
    p.getByRole("region", { name: "Notifications" }).getByText(text).waitFor();
  try {
    await fakePush(page, `https://fcm.googleapis.com/fcm/send/shot-${ulid()}`);
    await page.goto("/");
    await promptText(page, "Notifications are off for this phone.");
    await shoot(page, "notifications-off");

    const release = await hold(page, "**/api/push/subscriptions");
    await page.getByRole("button", { name: "Turn on notifications" }).click();
    await page.getByRole("button", { name: "Turning on…" }).waitFor();
    await shoot(page, "notifications-pending");
    release();
    // The prompt goes; the line below the list takes the focus (and scrolls into view).
    await page.getByText("Notifications on", { exact: true }).waitFor();
    await shoot(page, "notifications-on");

    const refused = await context.newPage();
    await fakePush(refused, `https://push.example.com/shot-${ulid()}`);
    await refused.goto("/");
    await refused
      .getByRole("button", { name: "Turn on notifications" })
      .click();
    await alert(refused, "This browser's push service isn't supported");
    await shoot(refused, "notifications-failed");
    await refused.close();

    const safari = await context.newPage();
    await asIos(safari, false);
    await safari.goto("/");
    await promptText(safari, "add Consent Layer to your Home Screen");
    await shoot(safari, "notifications-ios");
    await safari.close();

    await blockNotifications(page);
    await page.goto("/");
    await promptText(page, "Notifications are blocked for this site.");
    await shoot(page, "notifications-blocked");
  } finally {
    // Its subscriptions go with it: no later ask sends a push to the fake endpoints.
    await approver("POST", `/passkeys/${passkeyId}/revoke`);
    await clearHeld();
  }
});
