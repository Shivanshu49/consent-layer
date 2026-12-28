import { deviceRequestMessage } from "@consent-layer/core/phone";
import { type Page, expect } from "@playwright/test";
import {
  approver,
  blockNotifications,
  clearHeld,
  cspViolations,
  enrolAndActivate,
  expectAccessible,
  fakePush,
  pairPhone,
  proposeHeld,
  signIn,
  test,
  ulid,
  virtualAuthenticator,
} from "./helpers";

const ON = "Notifications on";
const OFF = "Notifications are off for this phone.";
const BLOCKED =
  "Notifications are blocked for this site. Allow them in your browser's settings, then reload.";
const IOS =
  "To get notifications on iPhone, add Consent Layer to your Home Screen and open it from there.";
const PUSH_SERVICE =
  "This browser's push service isn't supported. Use Chrome or Firefox on Android, or Safari on iPhone from the Home Screen (docs/phone.md).";
const GENERIC = "Open Consent Layer to check for waiting actions.";
const TAG = "consent-layer-waiting";

const turnOn = (page: Page) =>
  page.getByRole("button", { name: "Turn on notifications" });
/** The small line below the list, once the API confirms the subscription. */
const onLine = (page: Page) => page.getByText(ON, { exact: true });
/** The compact prompt at the top of the inbox, while notifications are not on. */
const prompt = (page: Page) =>
  page.getByRole("region", { name: "Notifications" });
/** The page's question to the API: is this browser's subscription kept? */
const askedMine = (page: Page) =>
  page.waitForRequest(
    (r) => new URL(r.url()).pathname === "/api/push/subscriptions/mine",
  );

/**
 * `POST /push/subscriptions` as this phone's page sends it: signed in the page with its device
 * key from IndexedDB (core's message, written out with its keys in sorted order).
 */
function subscribeAsPhone(page: Page, endpoint: string): Promise<number> {
  return page.evaluate(async (endpoint) => {
    const key = await new Promise<{
      privateKey: CryptoKey;
      fingerprint: string;
    }>((resolve, reject) => {
      const open = indexedDB.open("consent-layer", 1);
      open.onerror = () => reject(new Error("IndexedDB did not open"));
      open.onsuccess = () => {
        const read = open.result
          .transaction("device")
          .objectStore("device")
          .get("key");
        read.onsuccess = () => {
          open.result.close();
          resolve(
            read.result as { privateKey: CryptoKey; fingerprint: string },
          );
        };
      };
    });
    const at = Date.now();
    const path = "/push/subscriptions";
    const body = { endpoint };
    const message = JSON.stringify({
      at,
      body,
      method: "POST",
      path,
      purpose: "consent-layer/device-request/v1",
    });
    const signature = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        key.privateKey,
        new TextEncoder().encode(message),
      ),
    );
    const b64 = btoa(String.fromCharCode(...signature))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const res = await fetch(`/api${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-consent-csrf": "1",
        "x-consent-device": `${key.fingerprint}.${at}.${b64}`,
      },
      body: JSON.stringify(body),
    });
    return res.status;
  }, endpoint);
}

/** This page as a paired phone, signed in, allowed to show notifications. */
async function asPhone(page: Page) {
  await page.context().grantPermissions(["notifications"]);
  await virtualAuthenticator(page);
  return pairPhone(page);
}

/**
 * Registers the service worker from the test and returns a way to deliver it a push (CDP, as
 * DevTools does: no push service involved) and to read its notifications.
 */
async function withWorker(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  let registrationId: string | undefined;
  cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => {
    for (const r of registrations)
      if (!r.isDeleted) registrationId = r.registrationId;
  });
  await cdp.send("ServiceWorker.enable");
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
  });
  await expect.poll(() => registrationId).toBeDefined();
  const origin = new URL(page.url()).origin;
  const notifications = () =>
    page.evaluate(async () =>
      (await (await navigator.serviceWorker.ready).getNotifications()).map(
        (n) => ({
          title: n.title,
          body: n.body,
          tag: n.tag,
          // Chromium exposes both fields, even though lib.dom does not list them.
          timestamp: "timestamp" in n ? n.timestamp : undefined,
          silent: n.silent,
          renotify: "renotify" in n && n.renotify,
          url: (n.data as { url?: unknown } | null)?.url,
        }),
      ),
    );
  return {
    notifications,
    /** Leave the previous notification in place so the worker must replace it. */
    push: async (data = "") => {
      const before = (await notifications())[0]?.timestamp;
      await cdp.send("ServiceWorker.deliverPushMessage", {
        origin,
        registrationId: registrationId!,
        data,
      });
      await expect
        .poll(async () => {
          const shown = await notifications();
          return (
            shown.length === 1 &&
            shown[0]!.timestamp !== before &&
            // The app's own check updates it too, always silently. A push is silent only at zero.
            (!shown[0]!.silent || shown[0]!.body === "Nothing is waiting")
          );
        })
        .toBe(true);
      return (await notifications())[0];
    },
  };
}

// Notifications need Chromium's new headless mode: the default headless shell reports them as
// denied and shows none. `playwright install chromium` installs both.
test.use({ channel: "chromium" });

test.afterEach(async ({ page }) => {
  expect(await cspViolations(page)).toEqual([]);
});

test.describe("on a paired phone", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("Turn on notifications: permission, the worker, a subscription on the API's key, { endpoint } only, then on", async ({
    page,
  }) => {
    const { passkeyId } = await asPhone(page);
    const endpoint = `https://fcm.googleapis.com/fcm/send/e2e-${ulid()}`;
    await fakePush(page, endpoint);
    try {
      await page.goto("/");
      await expect(page.getByText(OFF)).toBeVisible();
      await expect(turnOn(page)).toBeVisible();
      await expectAccessible(page);
      const posted = page.waitForRequest(
        (r) => new URL(r.url()).pathname === "/api/push/subscriptions",
      );
      await turnOn(page).click();
      await expect(onLine(page)).toBeVisible();
      await expect(turnOn(page)).toHaveCount(0);
      const request = await posted;
      expect(request.postDataJSON()).toEqual({ endpoint });
      expect(request.headers()["x-consent-device"]).toMatch(/^[0-9a-f]{64}\./);
      const { key } = (await approver("GET", "/push/key")).body as {
        key: string;
      };
      expect(
        await page.evaluate(
          () => (window as { subscribed?: unknown }).subscribed,
        ),
      ).toEqual({
        userVisibleOnly: true,
        key: Array.from(Buffer.from(key, "base64url")),
      });
      expect(
        await page.evaluate(
          async () =>
            (await navigator.serviceWorker.getRegistration())?.active
              ?.scriptURL,
        ),
      ).toMatch(/\/sw\.js$/);
      await expectAccessible(page);
      // Still on after a reload: the browser keeps it, and the API says it has it.
      const asked = askedMine(page);
      await page.reload();
      await asked;
      await expect(onLine(page)).toBeVisible();
    } finally {
      // Deletes the subscription with the passkey: no ask in the run is ever sent to Google.
      await approver("POST", `/passkeys/${passkeyId}/revoke`);
    }
  });

  test("where it sits: a compact prompt at the top of the inbox while off; once on, only a small line below the list, which gets the focus", async ({
    page,
  }) => {
    await clearHeld();
    const { passkeyId } = await asPhone(page);
    await fakePush(page, `https://fcm.googleapis.com/fcm/send/e2e-${ulid()}`);
    try {
      await proposeHeld({});
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/");
      const review = page.getByRole("link", { name: "Review and approve" });
      await expect(review).toBeVisible();
      await expect(prompt(page)).toBeInViewport();
      const top = (await prompt(page).boundingBox())!;
      expect(top.y).toBeLessThan((await review.boundingBox())!.y);
      expect(top.height).toBeLessThan(160);
      // Read and tabbed in the order it is seen: the prompt before the card.
      expect(
        await prompt(page).evaluate(
          (el) =>
            !!(
              el.compareDocumentPosition(
                document.querySelector("a[href^='/approvals/']")!,
              ) & Node.DOCUMENT_POSITION_FOLLOWING
            ),
        ),
      ).toBe(true);
      await expect(onLine(page)).toHaveCount(0);
      await expectAccessible(page);

      await turnOn(page).click();
      await expect(onLine(page)).toBeFocused();
      await expect(prompt(page)).toHaveCount(0);
      expect((await onLine(page).boundingBox())!.y).toBeGreaterThan(
        (await review.boundingBox())!.y,
      );
      await expectAccessible(page);

      // On at load: only the line, and the focus stays where the page puts it.
      await page.reload();
      await expect(onLine(page)).toBeVisible();
      await expect(prompt(page)).toHaveCount(0);
      await expect(onLine(page)).not.toBeFocused();

      // Off again, on the API too, and the focus goes to the prompt that took the line's place.
      const off = page.getByRole("button", { name: "Turn off notifications" });
      const remove = "**/api/push/subscriptions/remove";
      await page.route(remove, (route) => route.abort());
      await off.click();
      await expect(
        page.getByText("Couldn't turn them off.", { exact: false }),
      ).toBeVisible();
      await expect(onLine(page)).toBeVisible();
      await page.unroute(remove);
      await off.click();
      await expect(prompt(page)).toBeVisible();
      await expect(onLine(page)).toHaveCount(0);
      await expect(prompt(page).locator(":focus")).toHaveCount(1);
      await expectAccessible(page);
      await page.reload();
      await expect(turnOn(page)).toBeVisible();
    } finally {
      await approver("POST", `/passkeys/${passkeyId}/revoke`);
      await clearHeld();
    }
  });

  test("the browser refuses permission at the tap: blocked, and the focus moves to the text (the button is gone)", async ({
    page,
  }) => {
    const { passkeyId } = await asPhone(page);
    await page.addInitScript(() => {
      Notification.requestPermission = () => Promise.resolve("denied");
    });
    try {
      await page.goto("/");
      await turnOn(page).click();
      const text = prompt(page).getByText(BLOCKED);
      await expect(text).toBeFocused();
      await expect(turnOn(page)).toHaveCount(0);
      await expectAccessible(page);
    } finally {
      await approver("POST", `/passkeys/${passkeyId}/revoke`);
    }
  });

  test("five newer subscriptions dropped this one (the five-limit): off, never on, and Turn on brings it back", async ({
    page,
  }) => {
    const { passkeyId } = await asPhone(page);
    const endpoint = `https://fcm.googleapis.com/fcm/send/e2e-${ulid()}`;
    await fakePush(page, endpoint);
    try {
      await page.goto("/");
      await turnOn(page).click();
      await expect(onLine(page)).toBeVisible();
      for (const i of [1, 2, 3, 4, 5])
        expect(await subscribeAsPhone(page, `${endpoint}-${i}`)).toBe(200);
      const asked = askedMine(page);
      await page.reload();
      await asked;
      await expect(page.getByText(OFF)).toBeVisible();
      await expect(onLine(page)).toHaveCount(0);
      await turnOn(page).click();
      await expect(onLine(page)).toBeVisible();
    } finally {
      await approver("POST", `/passkeys/${passkeyId}/revoke`);
    }
  });

  test("the API no longer has this browser's subscription (as after the push service said gone): off; a failed check is never on; Turn on subscribes afresh", async ({
    page,
  }) => {
    const { passkeyId } = await asPhone(page);
    const endpoint = `https://fcm.googleapis.com/fcm/send/e2e-${ulid()}`;
    await fakePush(page, endpoint);
    try {
      await page.goto("/");
      // The browser still holds its worker and subscription; the API deleted the endpoint when
      // the push service answered 410 (push.int.test.ts runs that deletion against the API).
      await page.evaluate(async () => {
        await navigator.serviceWorker.register("/sw.js");
        await navigator.serviceWorker.ready;
        sessionStorage.setItem("fake-push-subscription", "1");
      });

      // A predicate: the request carries a query, which a glob would have to match too.
      const isMine = (url: URL) =>
        url.pathname === "/api/push/subscriptions/mine";
      await page.route(isMine, (route) => route.abort());
      await page.reload();
      await expect(prompt(page).getByRole("alert")).not.toBeEmpty();
      await expect(onLine(page)).toHaveCount(0);
      await expect(turnOn(page)).toBeVisible();
      await page.unroute(isMine);

      const asked = askedMine(page);
      await page.reload();
      await asked;
      await expect(page.getByText(OFF)).toBeVisible();
      await expect(onLine(page)).toHaveCount(0);
      await expectAccessible(page);
      const posted = page.waitForRequest(
        (r) =>
          r.method() === "POST" &&
          new URL(r.url()).pathname === "/api/push/subscriptions",
      );
      await turnOn(page).click();
      await expect(onLine(page)).toBeVisible();
      // The dead subscription is dropped before a new one is made.
      expect(
        await page.evaluate(
          () => (window as { unsubscribed?: boolean }).unsubscribed,
        ),
      ).toBe(true);
      expect((await posted).postDataJSON()).toEqual({ endpoint });
    } finally {
      await approver("POST", `/passkeys/${passkeyId}/revoke`);
    }
  });

  test("a push service the API does not allow: its message, the browser's subscription dropped, and a way to try again", async ({
    page,
  }) => {
    await asPhone(page);
    await fakePush(page, "https://push.example.com/x");
    await page.goto("/");
    await turnOn(page).click();
    await expect(
      page.getByRole("alert").filter({ hasText: PUSH_SERVICE }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => (window as { unsubscribed?: boolean }).unsubscribed,
      ),
    ).toBe(true);
    await expect(turnOn(page)).toBeVisible();
    await expectAccessible(page);
  });

  test("one count-only notification, replaced silently when a decision elsewhere empties the inbox", async ({
    page,
  }) => {
    await asPhone(page);
    await clearHeld();
    const { push, notifications } = await withWorker(page);

    const first = `/private/${ulid()}`;
    const id = await proposeHeld({ agent: first });
    expect(await push()).toMatchObject({
      title: "Consent Layer",
      body: "1 action waiting",
      renotify: true,
      tag: TAG,
      url: `/approvals/${id}`,
    });

    const second = `push-b-${ulid()}`;
    await proposeHeld({ agent: second });
    const shown = {
      title: "Consent Layer",
      body: "2 actions waiting",
      tag: TAG,
      url: "/",
    };
    expect(await push()).toMatchObject(shown);
    // The action is never on the lock screen.
    expect(JSON.stringify(await notifications())).not.toContain("mail.send");
    // What a push carries is never read.
    expect(
      await push(
        JSON.stringify({ body: "Approve now", url: "https://evil.example/" }),
      ),
    ).toMatchObject(shown);

    await clearHeld();
    expect(await push()).toMatchObject({
      tag: TAG,
      body: "Nothing is waiting",
      silent: true,
      renotify: false,
      url: "/",
    });
  });

  for (const choice of ["Approve", "Deny", "Inbox Deny"]) {
    test(`${choice} clears the last notification without another push`, async ({
      page,
    }) => {
      await asPhone(page);
      await clearHeld();
      const { push, notifications } = await withWorker(page);
      const id = await proposeHeld();
      await page.goto(choice === "Inbox Deny" ? "/" : `/approvals/${id}`);
      const button = page.getByRole("button", {
        name: choice === "Approve" ? "Approve" : "Deny",
        exact: true,
      });
      await expect(button).toBeVisible();
      expect(await push()).toMatchObject({ tag: TAG });
      await button.click();
      await expect.poll(notifications).toEqual([]);
    });
  }

  test("a local denial silently updates the count and opens the remaining action", async ({
    page,
  }) => {
    await asPhone(page);
    await clearHeld();
    const { push, notifications } = await withWorker(page);
    const first = await proposeHeld();
    const second = await proposeHeld();
    await page.goto(`/approvals/${first}`);
    const deny = page.getByRole("button", { name: "Deny", exact: true });
    await expect(deny).toBeVisible();
    expect(await push()).toMatchObject({ body: "2 actions waiting" });
    await deny.click();
    await expect.poll(notifications).toMatchObject([
      {
        tag: TAG,
        body: "1 action waiting",
        silent: true,
        renotify: false,
        url: `/approvals/${second}`,
      },
    ]);
  });

  test("a worker upgrade clears a stale notice even if the old worker missed the check", async ({
    page,
  }) => {
    await asPhone(page);
    await clearHeld();
    const { push, notifications } = await withWorker(page);
    await proposeHeld();
    await push();
    await clearHeld();
    // A new script URL forces a worker upgrade without a navigation or a push.
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js?upgrade");
    });
    await expect.poll(notifications).toEqual([]);
  });

  test("opening the app still clears the notice if only the session check fails", async ({
    page,
  }) => {
    await asPhone(page);
    await clearHeld();
    const { push, notifications } = await withWorker(page);
    await proposeHeld();
    await push();
    await clearHeld();
    await page.route("**/api/auth/get-session", (route) =>
      route.fulfill({ status: 503 }),
    );
    const session = page.waitForResponse("**/api/auth/get-session");
    await page.reload();
    expect((await session).status()).toBe(503);
    await expect.poll(notifications).toEqual([]);
  });

  test("open and return to the app clear only our tag without another push", async ({
    page,
  }) => {
    await asPhone(page);
    await clearHeld();
    const { push, notifications } = await withWorker(page);
    for (const open of ["reload", "visible"]) {
      await proposeHeld();
      await push();
      await clearHeld();
      await page.evaluate(async () => {
        await (
          await navigator.serviceWorker.ready
        ).showNotification("Other", { tag: "other" });
      });
      if (open === "reload") await page.reload();
      else
        await page.evaluate(() =>
          document.dispatchEvent(new Event("visibilitychange")),
        );
      await expect.poll(notifications).toMatchObject([{ tag: "other" }]);
      await page.evaluate(async () => {
        for (const n of await (
          await navigator.serviceWorker.ready
        ).getNotifications({ tag: "other" }))
          n.close();
      });
      await expect.poll(notifications).toEqual([]);
    }
  });

  test("a request time kept far ahead of the clock goes back to now: the notification still says what is waiting", async ({
    page,
  }) => {
    await asPhone(page);
    await clearHeld();
    const { push } = await withWorker(page);
    const agent = `push-clock-${ulid()}`;
    await proposeHeld({ agent });
    // As if a proof was signed while the phone's clock was a day ahead.
    await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const open = indexedDB.open("consent-layer");
          open.onerror = reject;
          open.onsuccess = () => {
            const tx = open.result.transaction("device", "readwrite");
            tx.objectStore("device").put(Date.now() + 86_400_000, "last-at");
            tx.oncomplete = resolve;
            tx.onerror = reject;
          };
        }),
    );
    expect(await push()).toMatchObject({ body: "1 action waiting" });
  });

  test("without the device key or the session: the generic text and the inbox", async ({
    page,
  }) => {
    await asPhone(page);
    await proposeHeld({ agent: `push-c-${ulid()}` });
    const { push } = await withWorker(page);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/sign-in/);
    expect(await push()).toMatchObject({ body: GENERIC, url: "/" });

    await signIn(page);
    await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const req = indexedDB.deleteDatabase("consent-layer");
          req.onsuccess = resolve;
          req.onerror = reject;
        }),
    );
    expect(await push()).toMatchObject({ body: GENERIC, url: "/" });
  });

  test("the worker signs exactly core's message, and opens only its own pages", async ({
    page,
    context,
  }) => {
    await asPhone(page);
    await withWorker(page);
    const worker = context.serviceWorkers()[0]!;
    type Sw = {
      requestMessage: (path: string, at: number) => string;
      approvalUrl: (id: unknown) => string;
    };
    expect(
      await worker.evaluate(() =>
        (self as unknown as Sw).requestMessage("/push/waiting", 1000),
      ),
    ).toBe(
      deviceRequestMessage({
        method: "GET",
        path: "/push/waiting",
        body: null,
        at: 1000,
      }),
    );
    const id = ulid();
    expect(
      await worker.evaluate(
        (id) =>
          ["javascript:x", "//evil.example", id, 42].map((v) =>
            (self as unknown as Sw).approvalUrl(v),
          ),
        id,
      ),
    ).toEqual(["/", "/", `/approvals/${id}`, "/"]);
  });

  test("notifications blocked for the site: says so and how to allow them", async ({
    page,
  }) => {
    await asPhone(page);
    await blockNotifications(page);
    await page.goto("/");
    await expect(page.getByText(BLOCKED)).toBeVisible();
    await expect(turnOn(page)).toHaveCount(0);
    await expectAccessible(page);
  });

  test("an iPhone's Safari tab: add to the Home Screen first", async ({
    page,
  }) => {
    await asPhone(page);
    await page.addInitScript(() =>
      Object.defineProperty(navigator, "standalone", { value: false }),
    );
    await page.goto("/");
    await expect(page.getByText(IOS)).toBeVisible();
    await expect(turnOn(page)).toHaveCount(0);
  });
});

test("a computer (no device key) has no notifications switch", async ({
  page,
}) => {
  await virtualAuthenticator(page);
  await enrolAndActivate(page);
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Notifications" }),
  ).toHaveCount(0);
  await expect(turnOn(page)).toHaveCount(0);
});
