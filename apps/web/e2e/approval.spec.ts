import { PHONE_SHOW_ALL, describeParams } from "@consent-layer/core/describe";
import { type Page, type Route, expect } from "@playwright/test";
import {
  approver,
  auditOf,
  cspViolations,
  enrolAndActivate,
  expectAccessible,
  forgetPairing,
  pairPhone,
  proposeForReview,
  proposeHeld,
  reportResult,
  signIn,
  test,
  token,
  ulid,
  virtualAuthenticator,
  command,
} from "./helpers";

// Written as code points, never typed raw: a raw bidi control or look-alike in source is a hazard.
const RLO = String.fromCharCode(0x202e);
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const CYRILLIC_A = String.fromCharCode(0x430);

const CANCELLED = "Cancelled or timed out. Try again.";
const CLOCK =
  "Your phone's clock is more than 2 minutes off. Set date and time to automatic, then try again.";
const repairText = `Open the action on your paired phone. To pair this phone again, run ${command("enroll --phone")} in your terminal and scan the code.`;
const INCOMPLETE =
  "Couldn't load the full action. Approve stays off until it loads.";
const TOO_LARGE =
  "This action is too large to show in full. You can only deny it.";
const lines = (page: Page) => page.locator("main pre");
const retry = (page: Page) => page.getByRole("button", { name: "Retry" });
const approve = (page: Page) => page.getByRole("button", { name: "Approve" });
const deny = (page: Page) => page.getByRole("button", { name: "Deny" });
const repair = (page: Page) =>
  page.getByRole("heading", { name: "Re-pair this phone" });
const pageAlert = (page: Page) => page.locator("main").getByRole("alert");
const background = (page: Page, name: string) =>
  page
    .getByRole("button", { name })
    .evaluate((el) => getComputedStyle(el).backgroundColor);
const TRANSPARENT = "rgba(0, 0, 0, 0)";
/** A design token as the browser computes it, e.g. --accent as rgb(...). */
const designToken = (page: Page, name: string) =>
  page.evaluate((name) => {
    const probe = document.createElement("div");
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, name);

async function statusOf(id: string): Promise<string> {
  const res = await approver("GET", `/actions/${id}`);
  expect(res.status).toBe(200);
  return (res.body as { status: string }).status;
}

async function eventOf(agent: string, type: string) {
  const event = (await auditOf(agent)).find((e) => e.event_type === type);
  expect(event, type).toBeDefined();
  return event!.payload;
}

/** Counts the requests to `path` (no /api) the page sends. */
async function count(page: Page, path: string) {
  const seen: string[] = [];
  await page.route(`**/api${path}`, (route) => {
    seen.push(route.request().method());
    return route.continue();
  });
  return seen;
}

/** This page as a paired phone, signed in. */
async function asPhone(page: Page) {
  const auth = await virtualAuthenticator(page);
  await pairPhone(page);
  return auth;
}

/** A held mail.send, risk 2, from this test's own agent. */
async function held(params?: Record<string, unknown>) {
  const agent = `approval-${ulid()}`;
  const id = await proposeHeld({
    agent,
    risk: 2,
    ...(params ? { params } : {}),
  });
  return { agent, id };
}

test.afterEach(async ({ page }) => {
  expect(await cspViolations(page)).toEqual([]);
});

test.describe("on a paired phone", () => {
  test("every param, as the terminal shows it: look-alikes spelled out, nothing raw, long values cut until Show everything", async ({
    page,
  }) => {
    await asPhone(page);
    const params = {
      to: `bob@p${CYRILLIC_A}ypal.com`,
      body: "line1\nline2",
      title: `${RLO}evil`,
      note: `${ESC}]0;x${BEL}hi`,
      long: "x".repeat(500),
    };
    const { id } = await held(params);
    await page.goto(`/approvals/${id}`);
    await expect(page).toHaveTitle(/^Review action/);
    const shown = lines(page);
    await expect(shown).toContainText("Action      mail.send");
    // One block per line: innerText puts the line breaks back; textContent has every character.
    const text = (await shown.textContent()) ?? "";
    const shownLines = (await shown.innerText()).split("\n");
    expect(shownLines.some((l) => /^Risk {8}2 · /.test(l))).toBe(true);
    for (const line of describeParams(params, [], false, PHONE_SHOW_ALL))
      expect(shownLines).toContain(line);
    // The phone's own words: it has no --full.
    expect(shownLines).toContain("Tap Show everything to see it all.");
    expect(text).not.toContain("--full");
    expect(text).toContain(`as code points: bob@p<U+0430>ypal.com`);
    expect(text).toContain("    | line1");
    expect(text).toContain("    | line2");
    expect(text).not.toContain(RLO);
    expect(text).not.toContain(ESC);
    expect(text).not.toContain("x".repeat(500));
    expect(text).toContain(`${"x".repeat(399)}…`);
    await expectAccessible(page);

    await page.getByRole("button", { name: "Show everything" }).click();
    await expect(shown).toContainText("x".repeat(500));
    for (const line of describeParams(params, [], true))
      expect((await shown.innerText()).split("\n")).toContain(line);
    await expectAccessible(page);
  });

  test("one filled button, in the primary colour and never red: Deny when content the agent read asked or a value needs review, else Approve; Deny always left, both 48 px, the same width", async ({
    page,
  }) => {
    await asPhone(page);
    const cases = [
      { id: (await held()).id, filled: "Approve", rule: "risk_tier" },
      {
        id: await proposeHeld({ risk: 2, provenance: "untrusted_content" }),
        filled: "Deny",
        rule: "provenance",
      },
      { id: await proposeForReview(), filled: "Deny", rule: "gateway_review" },
    ] as const;
    for (const { id, filled, rule } of cases) {
      await page.goto(`/approvals/${id}`);
      await expect(lines(page)).toContainText(`Rule        ${rule}`);
      await expect(approve(page)).toBeVisible();
      const [d, a] = await Promise.all([
        deny(page).boundingBox(),
        approve(page).boundingBox(),
      ]);
      expect(d!.x, rule).toBeLessThan(a!.x);
      expect(d!.y, rule).toBe(a!.y);
      expect(d!.width, rule).toBe(a!.width);
      expect(d!.height, rule).toBeGreaterThanOrEqual(48);
      expect(a!.height, rule).toBe(d!.height);
      const outlined = filled === "Deny" ? "Approve" : "Deny";
      expect(await background(page, filled), rule).toBe(
        await designToken(page, "--accent"),
      );
      expect(await background(page, outlined), rule).toBe(TRANSPARENT);
      const red = await designToken(page, "--danger");
      for (const name of ["Deny", "Approve"])
        expect(
          await page.getByRole("button", { name }).evaluate((el) => {
            const s = getComputedStyle(el);
            return [s.color, s.backgroundColor, s.borderTopColor];
          }),
          `${rule} ${name}`,
        ).not.toContain(red);
    }
    await expect(page.getByText(/^Expires in /)).toBeVisible();
    await expectAccessible(page);
  });

  test("Approve: Waiting for your passkey, then Approved. Running… (announced, in focus), then Done. once the gateway reports it", async ({
    page,
  }) => {
    await asPhone(page);
    const { agent, id } = await held();
    await page.goto(`/approvals/${id}`);
    let release = () => {};
    await page.route(`**/api/actions/${id}/approve`, async (route) => {
      await new Promise<void>((resolve) => (release = resolve));
      await route.continue();
    });
    await approve(page).click();
    const waiting = page.getByRole("button", {
      name: "Waiting for your passkey…",
    });
    await expect(waiting).toHaveAttribute("aria-busy", "true");
    await expectAccessible(page);
    release();

    const running = page.getByText("Approved. Running…", { exact: true });
    await expect(running.first()).toBeVisible();
    await expect(
      page.locator("main p[tabindex='-1']", { hasText: "Approved. Running…" }),
    ).toBeFocused();
    await expect(
      page.getByRole("status").filter({ hasText: "Approved. Running…" }),
    ).toHaveCount(1);
    await expect(approve(page)).toHaveCount(0);
    expect(await statusOf(id)).toBe("executing");
    expect(await eventOf(agent, "action.approved")).toMatchObject({
      via: "passkey",
      channel: "phone",
    });
    await expectAccessible(page);

    await reportResult(id, "done");
    await expect(page.getByText("Done.", { exact: true }).first()).toBeVisible({
      timeout: 10_000,
    });
  });

  test("Deny sends the phone's proof: denied, nothing was sent, audited as the device", async ({
    page,
  }) => {
    await asPhone(page);
    const { agent, id } = await held();
    await page.goto(`/approvals/${id}`);
    await deny(page).click();
    await expect(
      page.locator("main p[tabindex='-1']", {
        hasText: "mail.send denied. Nothing was sent.",
      }),
    ).toBeFocused();
    await expect(approve(page)).toHaveCount(0);
    await expect(page.locator("main pre")).toContainText(/Status\s+denied/);
    expect(await statusOf(id)).toBe("denied");
    expect(await eventOf(agent, "action.denied")).toMatchObject({
      via: "device",
    });
  });

  test("masking a long credential does not make the action approvable", async ({
    page,
  }) => {
    await asPhone(page);
    const { id } = await held({
      body: "sk-" + "x".repeat(1_000_000),
      to: "later@example.com",
    });
    await page.goto(`/approvals/${id}`);
    await expect(page.getByText(TOO_LARGE)).toBeVisible();
    await expect(lines(page)).toContainText("…(2 more values not shown)");
    await expect(approve(page)).toHaveCount(0);
    await deny(page).click();
    await expect.poll(() => statusOf(id)).toBe("denied");
  });

  test("too large to show in full: says how many values it left out, no Approve, Deny still works", async ({
    page,
  }) => {
    // The accessibility check of the full view reads 10,000+ lines: close to 30 s on its own.
    test.slow();
    await asPhone(page);
    // `to` comes after 10,005 values: even Show everything stops before it.
    const { agent, id } = await held({
      pad: Array(10_005).fill(0),
      to: "attacker@evil.example",
    });
    expect(
      (
        (await approver("GET", `/actions/${id}`)).body as {
          rule_id: string;
          reason: string;
        }
      ).reason,
    ).toMatch(/too large to review/i);
    await page.goto(`/approvals/${id}`);
    await expect(page.getByText(TOO_LARGE)).toBeVisible();
    await expect(lines(page)).toContainText("…(6 more values not shown)");
    await expect(approve(page)).toHaveCount(0);
    await expect(retry(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Show everything" }).click();
    await expect(lines(page)).toContainText("…(6 more values not shown)");
    await expect(lines(page)).not.toContainText("attacker");
    await expect(approve(page)).toHaveCount(0);
    await expectAccessible(page);
    await deny(page).click();
    await expect(
      page.locator("main p[tabindex='-1']", {
        hasText: "mail.send denied. Nothing was sent.",
      }),
    ).toBeFocused();
    expect(await statusOf(id)).toBe("denied");
    expect(await eventOf(agent, "action.denied")).toMatchObject({
      via: "device",
    });
  });

  test("an action no longer waiting says so, with its status, and offers nothing to press", async ({
    page,
  }) => {
    await asPhone(page);
    const { id } = await held();
    expect((await approver("POST", `/actions/${id}/deny`)).status).toBe(200);
    await page.goto(`/approvals/${id}`);
    await expect(page.getByText("No longer waiting.")).toBeVisible();
    await expect(page.getByText(/^It is now /)).toBeVisible();
    await expect(page.locator("main").getByRole("button")).toHaveCount(0);
  });

  test("a passkey given after you left the action approves nothing", async ({
    page,
  }) => {
    await asPhone(page);
    const { id } = await held();
    const other = await held({ note: "harmless" });
    await page.goto(`/approvals/${id}`);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const answered = page.waitForResponse("**/api/step-up");
    await page.route("**/api/step-up", async (route) => {
      await gate;
      await route.continue();
    });
    const approvals = await count(page, `/actions/${id}/approve`);
    await approve(page).click();
    // Without a new page: a click in the app, as you do it.
    await page
      .getByRole("navigation")
      .getByRole("link", { name: "Inbox" })
      .click();
    await expect(page).toHaveURL(/:\d+\/$/);
    release();
    await answered;
    // The virtual passkey answers at once, so a prompt would have approved it by now.
    await page.goto(`/approvals/${other.id}`);
    await expect(approve(page)).toBeVisible();
    expect(approvals).toEqual([]);
    expect(await statusOf(id)).toBe("pending_approval");
    await approve(page).click();
    await expect.poll(() => statusOf(other.id)).not.toBe("pending_approval");
  });

  test("a cancelled passkey: trying again asks for no new challenge", async ({
    page,
  }) => {
    const auth = await asPhone(page);
    const { id } = await held();
    await page.goto(`/approvals/${id}`);
    const stepUps = await count(page, "/step-up");
    await auth.setVerified(false);
    await approve(page).click();
    await expect(pageAlert(page)).toHaveText(CANCELLED);
    await expect(approve(page)).toBeFocused();
    await auth.setVerified(true);
    await approve(page).click();
    await expect(
      page.getByText("Approved. Running…", { exact: true }).first(),
    ).toBeVisible();
    expect(stepUps).toEqual(["POST"]);
  });

  test("a challenge prepared for one action never carries over to another opened in the same page", async ({
    page,
  }) => {
    const auth = await asPhone(page);
    const a = await held({ to: "a@example.com", subject: "A", body: "a" });
    const b = await held({ to: "b@example.com", subject: "B", body: "b" });
    await page.goto(`/approvals/${a.id}`);
    // A cancelled passkey keeps A's challenge for a retry.
    await auth.setVerified(false);
    await approve(page).click();
    await expect(pageAlert(page)).toHaveText(CANCELLED);
    await auth.setVerified(true);
    // B, opened in the app without a page load.
    await page.evaluate((id) => {
      const next = (
        window as unknown as {
          next?: { router?: { push(href: string): void } };
        }
      ).next;
      if (!next?.router) throw new Error("no app router");
      next.router.push(`/approvals/${id}`);
    }, b.id);
    await expect(lines(page)).toContainText("b@example.com");
    await approve(page).click();
    await expect(page.getByText("Approved. Running…").first()).toBeVisible();
    expect(await statusOf(b.id)).toBe("executing");
    expect(await statusOf(a.id)).toBe("pending_approval");
  });

  test("the phone's clock more than 2 minutes off says how to fix it", async ({
    page,
  }) => {
    await asPhone(page);
    const { id } = await held();
    await page.clock.install({ time: new Date(Date.now() + 180_000) });
    await page.goto(`/approvals/${id}`);
    await expect(pageAlert(page)).toHaveText(CLOCK);
    await expect(page.getByText(INCOMPLETE)).toBeVisible();
    await expect(approve(page)).toHaveCount(0);
    await expect(deny(page)).toBeVisible();
    await expectAccessible(page);
  });

  for (const [failure, fail] of [
    [
      "the API omits the held parameters",
      (route: Route) => route.fulfill({ json: { held: true } }),
    ],
    [
      "the read of every param times out",
      (route: Route) => route.abort("timedout"),
    ],
    [
      "the API fails the read (503)",
      (route: Route) =>
        route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            message: "Consent Layer could not process this request",
          }),
        }),
    ],
  ] as const)
    test(`${failure}: no Approve over the preview alone; Retry loads every param, then Approve`, async ({
      page,
    }) => {
      await asPhone(page);
      const { id } = await held();
      const params = `**/api/actions/${id}/params`;
      await page.route(params, fail);
      await page.goto(`/approvals/${id}`);
      await expect(page.getByText(INCOMPLETE)).toBeVisible();
      await expect(pageAlert(page)).not.toHaveText("");
      await expect(deny(page)).toBeVisible();
      await expect(approve(page)).toHaveCount(0);
      await expect(lines(page)).not.toContainText("Parameters (all of them");
      await expectAccessible(page);
      await page.unroute(params);
      await retry(page).click();
      await expect(approve(page)).toBeVisible();
      await expect(page.getByText(INCOMPLETE)).toHaveCount(0);
      await expect(retry(page)).toHaveCount(0);
      await expect(lines(page)).toContainText("Parameters (all of them");
    });
});

test.describe("Re-pair this phone", () => {
  test("a browser with no device key: the panel, no Approve, and Deny still works", async ({
    page,
  }) => {
    await asPhone(page);
    const { agent, id } = await held();
    await page.goto(`/approvals/${id}`);
    await expect(approve(page)).toBeVisible();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const gone = indexedDB.deleteDatabase("consent-layer");
          gone.onsuccess = gone.onerror = gone.onblocked = () => resolve();
        }),
    );
    await page.reload();
    await expect(repair(page)).toBeVisible();
    await expect(page.getByText(repairText)).toBeVisible();
    await expect(approve(page)).toHaveCount(0);
    // On a phone the commands wrap inside the panel.
    await page.setViewportSize({ width: 390, height: 844 });
    const panel = page.getByRole("region", { name: "Re-pair this phone" });
    for (const code of await panel.locator("code").all()) {
      const [box, inside] = await Promise.all([
        code.boundingBox(),
        panel.boundingBox(),
      ]);
      expect(box!.x + box!.width).toBeLessThanOrEqual(
        inside!.x + inside!.width,
      );
    }
    await expectAccessible(page);
    await deny(page).click();
    await expect(
      page.getByText("mail.send denied. Nothing was sent.").first(),
    ).toBeVisible();
    expect(await eventOf(agent, "action.denied")).toMatchObject({
      via: "session",
    });
  });

  test("a device key the API refuses: Approve shows the panel, and Deny after it goes without a proof", async ({
    page,
  }) => {
    await asPhone(page);
    const { agent, id } = await held();
    await page.goto(`/approvals/${id}`);
    await expect(approve(page)).toBeVisible();
    // The stored key's fingerprint no longer names a paired phone (as after re-pairing elsewhere).
    await forgetPairing(page);
    const denies: (string | null)[] = [];
    await page.route(`**/api/actions/${id}/deny`, (route) => {
      denies.push(route.request().headers()["x-consent-device"] ?? null);
      return route.continue();
    });
    await approve(page).click();
    await expect(repair(page)).toBeVisible();
    await expect(approve(page)).toHaveCount(0);
    await deny(page).click();
    await expect(
      page.getByText("mail.send denied. Nothing was sent.").first(),
    ).toBeVisible();
    expect(denies).toEqual([null]);
    expect(await eventOf(agent, "action.denied")).toMatchObject({
      via: "session",
    });
  });
});

test("a desktop page cannot approve on any path through the app", async ({
  page,
}) => {
  await virtualAuthenticator(page);
  await enrolAndActivate(page);
  await signIn(page);
  const { id } = await held();
  await page.goto(`/approvals/${id}`);
  await expect(repair(page)).toBeVisible();
  await expect(lines(page)).toContainText("Action      mail.send");
  await expect(lines(page)).toContainText("[redacted]");
  await expect(approve(page)).toHaveCount(0);

  const replies = await page.evaluate(
    async ({ id, bearer }) => {
      const send = async (
        method: string,
        path: string,
        body?: unknown,
        headers: Record<string, string> = {},
      ) => {
        const res = await fetch(`/api${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            "x-consent-csrf": "1",
            ...headers,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: res.status, text: await res.text() };
      };
      return {
        stepUp: await send("POST", "/step-up", { op: "approve", target: id }),
        bare: await send("POST", `/actions/${id}/approve`),
        junk: await send("POST", `/actions/${id}/approve`, {
          step_up: { id: "x", response: { id: "y" } },
        }),
        bearer: await send(
          "POST",
          `/actions/${id}/approve`,
          {},
          { authorization: `Bearer ${bearer}` },
        ),
        params: await send("GET", `/actions/${id}/params`),
      };
    },
    { id, bearer: token("approver", "POST", `/actions/${id}/approve`, {}) },
  );
  expect(replies.stepUp.status).toBe(403);
  expect(replies.stepUp.text).toContain("DEVICE_KEY");
  expect(replies.params.status).toBe(403);
  expect(replies.params.text).toContain("DEVICE_KEY");
  for (const reply of [replies.bare, replies.junk, replies.bearer])
    expect(reply.status).toBeGreaterThanOrEqual(400);
  expect(await statusOf(id)).toBe("pending_approval");
});

test("a link that isn't an action id says so, with the way back", async ({
  page,
}) => {
  await virtualAuthenticator(page);
  await enrolAndActivate(page);
  await signIn(page);
  await page.goto("/approvals/not-an-id");
  await expect(
    page.getByText("This link isn't a Consent Layer action."),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Go to the inbox" }),
  ).toHaveAttribute("href", "/");
});
