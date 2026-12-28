import { expect, type Page } from "@playwright/test";
import {
  approve,
  approver,
  claimWork,
  clearHeld,
  confirmDelayPolicy,
  cspViolations,
  expectAccessible,
  proposeHeld,
  proposeStaged,
  reportResult,
  saveSignedInSession,
  sessionFile,
  test,
} from "./helpers";

// Written as code points, never typed raw: a raw bidi control in source is a hazard.
const RLO = String.fromCharCode(0x202e);

const SESSION = sessionFile("timeline");
// Agent names of this run only: other specs' actions share the database.
const RUN = Date.now().toString(36);
const agentName = (name: string) => `${name}-${RUN}`;

/** The confirmed manifest names the undo call (helpers.ts OWN). */
const TRASH = {
  action: "mail.trash",
  risk: 2,
  reversible: true,
  external: false,
  affects: ["data"],
  description: "Move a message to the trash.",
};

const rows = (page: Page) =>
  page.getByRole("list", { name: "Actions" }).getByRole("listitem");
const rowOf = (page: Page, agent: string) =>
  rows(page).filter({ hasText: agent });
const filter = (page: Page) => page.getByLabel("Agent");
const verify = (page: Page) =>
  page.getByRole("button", { name: "Verify audit log" });

async function optionTexts(page: Page): Promise<string[]> {
  return filter(page).evaluate((select) =>
    Array.from((select as HTMLSelectElement).options, (o) => o.text),
  );
}

test.use({ storageState: SESSION });
test.beforeAll(async ({ browser }) => {
  await saveSignedInSession(browser, SESSION);
  // Also lifts the rate limit on this run's (until now unconfirmed) gateway.
  await confirmDelayPolicy();
});
test.beforeEach(clearHeld);

test("every action, newest first, its status in an icon and words; the agent filter", async ({
  page,
}) => {
  const [a, b] = [agentName("e2e-agent"), agentName("other-agent")];
  await proposeHeld({ agent: a });
  await proposeStaged({ agent: b });
  const denied = await proposeHeld({ agent: a });
  expect((await approver("POST", `/actions/${denied}/deny`)).status).toBe(200);

  await page.goto("/timeline");
  await expect(page.getByRole("heading", { name: "Timeline" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Timeline" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const first = rows(page);
  await expect(first.nth(0)).toContainText("denied");
  await expect(first.nth(0)).toContainText(a);
  await expect(first.nth(1)).toContainText("scheduled");
  await expect(first.nth(1)).toContainText(b);
  await expect(first.nth(1)).toContainText("gmail.send");
  await expect(first.nth(2)).toContainText("waiting for approval");
  await expect(first.nth(2)).toContainText("mail.send");
  for (const i of [0, 1, 2])
    await expect(first.nth(i).locator("svg").first()).toBeVisible();
  // Local time, as the browser writes it.
  const { created_at } = (await approver("GET", `/actions/${denied}`)).body as {
    created_at: string;
  };
  const local = await page.evaluate(
    (iso) =>
      new Date(iso).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    created_at,
  );
  await expect(first.nth(0)).toContainText(local);
  await expectAccessible(page);

  await filter(page).focus();
  await expect.poll(() => optionTexts(page)).toContain(b);
  expect((await optionTexts(page))[0]).toBe("All agents");
  expect(await optionTexts(page)).toContain(a);
  await filter(page).selectOption({ label: b });
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText(b);
  await expectAccessible(page);
  await filter(page).selectOption({ label: "All agents" });
  await expect(rowOf(page, a)).toHaveCount(2);
});

test("an agent name is plain text in the filter, cut short; a long list says it is cut", async ({
  page,
}) => {
  const hostile = `${RLO}${agentName("x").padEnd(199, "x")}`;
  await proposeHeld({ agent: hostile });
  await page.goto("/timeline");
  await filter(page).focus();
  const clean = hostile.slice(1);
  await expect
    .poll(async () =>
      (await optionTexts(page)).find((t) => t.startsWith(clean.slice(0, 20))),
    )
    .toBeTruthy();
  const shown = (await optionTexts(page)).find((t) =>
    t.startsWith(clean.slice(0, 20)),
  );
  expect(shown).not.toContain(RLO);
  expect(shown?.length).toBeLessThanOrEqual(60);
  expect(shown?.endsWith("…")).toBe(true);
  // The row shows the name (cut at 200, clean) without making the page scroll sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(rows(page).first()).toContainText(clean.slice(0, 50));
  expect(await rows(page).first().textContent()).not.toContain(RLO);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);

  await page.route(
    (url) => url.pathname === "/api/agents",
    (route) =>
      route.fulfill({ json: { agents: ["one", "two"], truncated: true } }),
  );
  await page.reload();
  await expect(
    page.getByText("More agents exist. Showing the first 200."),
  ).toBeVisible();
  expect(await cspViolations(page)).toEqual([]);
});

test("pages of 50: Show older loads the rest, then That's everything", async ({
  page,
}) => {
  const agent = agentName("many");
  for (let i = 0; i < 51; i++) await proposeHeld({ agent });
  await page.goto("/timeline");
  await filter(page).focus();
  await expect.poll(() => optionTexts(page)).toContain(agent);
  await filter(page).selectOption({ label: agent });
  await expect(rows(page)).toHaveCount(50);
  await page.getByRole("button", { name: "Show older" }).click();
  await expect(rows(page)).toHaveCount(51);
  await expect(page.getByText("That's everything.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Show older" })).toHaveCount(0);
  // Focus goes to the first row loaded, never lost with the button.
  await expect(
    rows(page).nth(50).getByText("mail.send", { exact: true }),
  ).toBeFocused();
});

test("a whole page of newer actions between two reads: only the new page is kept, and it says so (review M1)", async ({
  page,
}) => {
  await page.clock.install();
  const agent = agentName("burst");
  await proposeHeld({ agent });
  await proposeHeld({ agent });
  await page.goto("/timeline");
  await filter(page).focus();
  await expect.poll(() => optionTexts(page)).toContain(agent);
  await filter(page).selectOption({ label: agent });
  await expect(rows(page)).toHaveCount(2);
  await expect(page.getByText("That's everything.")).toBeVisible();

  // A staged send, then 50 more actions, all before the next read. The page's clock runs in real
  // time until paused, and 51 proposals can take longer than a poll: pause it, so only runFor reads.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 100);
  await proposeStaged({ agent });
  for (let i = 0; i < 50; i++) await proposeHeld({ agent });
  await page.clock.runFor(5_000);
  const notice = "Newer actions arrived. Older rows were reloaded.";
  // The visible notice (the live region says the same words, for screen readers).
  const shownNotice = page.getByRole("paragraph").filter({ hasText: notice });
  await expect(shownNotice).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: notice }),
  ).toHaveCount(1);
  await expect(rows(page)).toHaveCount(50);
  await expect(page.getByText("That's everything.")).toHaveCount(0);
  // Real time again: axe waits on timers.
  await page.clock.resume();
  await expectAccessible(page);

  // Show older reads on from the new page: the staged send is back, and so are the first two.
  await page.getByRole("button", { name: "Show older" }).click();
  await expect(rows(page)).toHaveCount(53);
  await expect(rows(page).filter({ hasText: "gmail.send" })).toContainText(
    "Runs in",
  );
  await expect(page.getByText("That's everything.")).toBeVisible();
  await expect(shownNotice).toHaveCount(0);
});

test("a Show older reply that lands after a reload is dropped, so no gap opens (P2.1c re-check)", async ({
  page,
}) => {
  await page.clock.install();
  const real = (
    await approver(
      "GET",
      `/actions/${await proposeHeld({ agent: agentName("race") })}`,
    )
  ).body as Record<string, unknown>;
  // Ids in order by n, newest first: the API's order.
  const id = (n: number) => `01K${String(n).padStart(23, "0")}`;
  const make = (from: number, action: string) =>
    Array.from({ length: 50 }, (_, i) => ({
      ...real,
      id: id(from - i),
      action,
      status: "done",
      execute_at: null,
      expires_at: null,
    }));
  let head = make(150, "first.page");
  const older = make(100, "old.row");
  let releaseOlder = () => {};
  const olderHeld = new Promise<void>((resolve) => (releaseOlder = resolve));
  let olderAsked = () => {};
  const asked = new Promise<void>((resolve) => (olderAsked = resolve));
  await page.route(
    (url) => url.pathname === "/api/actions",
    async (route) => {
      if (!new URL(route.request().url()).searchParams.has("after"))
        return route.fulfill({ json: head });
      // Show older: held until the poll has reloaded the list.
      olderAsked();
      await olderHeld;
      return route.fulfill({ json: older });
    },
  );
  await page.goto("/timeline");
  await expect(rows(page)).toHaveCount(50);
  const showOlder = page.getByRole("button", { name: "Show older" });
  await showOlder.click();
  await asked;

  // A whole page of newer actions arrives before the older page does.
  head = make(250, "new.page");
  await page.clock.runFor(5_000);
  const notice = page
    .getByRole("paragraph")
    .filter({ hasText: "Newer actions arrived. Older rows were reloaded." });
  await expect(notice).toBeVisible();
  await expect(rows(page).filter({ hasText: "new.page" })).toHaveCount(50);

  const landed = page.waitForResponse((res) =>
    new URL(res.url()).searchParams.has("after"),
  );
  releaseOlder();
  await landed;
  await expect(showOlder).not.toHaveAttribute("aria-busy", "true");
  // Dropped: rows 100 down to 51 would sit under 250 down to 201, hiding 200 down to 101.
  await expect(rows(page)).toHaveCount(50);
  await expect(rows(page).filter({ hasText: "old.row" })).toHaveCount(0);
  await expect(notice).toBeVisible();
  await expect(showOlder).toBeVisible();
});

test("the agent filter keeps its options while it has focus; a new list applies on blur (review, Info 8)", async ({
  page,
}) => {
  let reads = 0;
  let releaseFirst = () => {};
  const firstRead = new Promise<void>((resolve) => (releaseFirst = resolve));
  await page.route(
    (url) => url.pathname === "/api/agents",
    async (route) => {
      const n = ++reads;
      if (n === 1) await firstRead;
      return route.fulfill({
        json: {
          agents: n === 1 ? ["alpha", "beta"] : ["aardvark", "alpha", "beta"],
          truncated: false,
        },
      });
    },
  );
  await page.goto("/timeline");
  // Focus before the first list arrives: it still fills the filter (nothing to mis-pick yet).
  await filter(page).focus();
  releaseFirst();
  await expect
    .poll(() => optionTexts(page))
    .toEqual(["All agents", "alpha", "beta"]);
  await filter(page).blur();
  await filter(page).focus();
  await expect.poll(() => reads).toBe(2);
  // Read while the picker may be open: the options stay as they were on screen.
  expect(await optionTexts(page)).toEqual(["All agents", "alpha", "beta"]);
  const asked = page.waitForRequest(
    (req) => new URL(req.url()).searchParams.get("agent") === "beta",
  );
  await filter(page).selectOption({ label: "beta" });
  await asked;
  await filter(page).blur();
  await expect
    .poll(() => optionTexts(page))
    .toEqual(["All agents", "aardvark", "alpha", "beta"]);
  expect(
    await filter(page).evaluate(
      (select) =>
        (select as HTMLSelectElement).selectedOptions[0]?.textContent ?? "",
    ),
  ).toBe("beta");
});

test("a staged action counts down to its run and can be cancelled before it runs", async ({
  page,
}) => {
  const agent = agentName("staged");
  const { id } = await proposeStaged({ agent });
  await page.goto("/timeline");
  const row = rowOf(page, agent);
  await expect(row).toContainText(/Runs in 1:\d\d/);
  await expectAccessible(page);

  let release = () => {};
  await page.route(`**/api/actions/${id}/cancel`, async (route) => {
    await new Promise<void>((resolve) => (release = resolve));
    await route.continue();
  });
  await row.getByRole("button", { name: /^Cancel/ }).click();
  const cancelling = row.getByRole("button", { name: "Cancelling…" });
  await expect(cancelling).toHaveAttribute("aria-busy", "true");
  await expect(cancelling).toBeFocused();
  release();
  const done = row.getByText("Cancelled before it ran.");
  await expect(done).toBeFocused();
  await expect(row.getByRole("button", { name: /^Cancel/ })).toHaveCount(0);
  expect(
    ((await approver("GET", `/actions/${id}`)).body as { status: string })
      .status,
  ).toBe("cancelled");
  await expectAccessible(page);
});

test("a cancel the API refuses (the kill switch went on) says why", async ({
  page,
}) => {
  await page.clock.install();
  const agent = agentName("refused");
  await proposeStaged({ agent });
  await page.goto("/timeline");
  const row = rowOf(page, agent);
  await expect(row).toContainText("Runs in");
  expect((await approver("POST", "/kill-switch", { on: true })).status).toBe(
    200,
  );
  try {
    await row.getByRole("button", { name: /^Cancel/ }).click();
    const refused = page
      .getByRole("alert")
      .filter({ hasText: "Couldn't cancel gmail.send. Cannot cancel" });
    await expect(refused).toBeVisible();
    await expect(refused).toBeFocused();
    await expect(page.getByText("Cancelled before it ran.")).toHaveCount(0);
  } finally {
    expect((await approver("POST", "/kill-switch", { on: false })).status).toBe(
      200,
    );
  }
});

test("the undo window ticks for the eye, is announced at 1 minute and at the end, then says Due now", async ({
  page,
}) => {
  await page.clock.install();
  const agent = agentName("due");
  const { execute_at } = await proposeStaged({ agent });
  await page.goto("/timeline");
  const row = rowOf(page, agent);
  await expect(row).toContainText("Runs in");
  const said = page.getByRole("status").filter({ hasText: "gmail.send" });
  const left = async () =>
    Date.parse(execute_at) - (await page.evaluate(() => Date.now()));

  await page.clock.fastForward((await left()) - 62_000);
  await expect(row).toContainText("Runs in 1:0");
  await expect(said).toHaveCount(0);
  await page.clock.fastForward(3_000);
  await expect(said).toHaveText("gmail.send runs in 1 minute.");
  await page.clock.fastForward(60_000);
  await expect(said).toHaveText("gmail.send is due now.");
  await expect(row).toContainText("Due now");
  // The API still says staged: Cancel stays.
  await expect(row.getByRole("button", { name: /^Cancel/ })).toBeVisible();
  await expect(
    row.locator('[aria-hidden="true"]', { hasText: "Due now" }),
  ).toHaveCount(1);
});

test("a waiting action points to the inbox; Details shows what it would do and why", async ({
  page,
}) => {
  const agent = agentName("waiting");
  const id = await proposeHeld({ agent });
  await page.goto("/timeline");
  const row = rowOf(page, agent);
  await expect(
    row.getByRole("link", { name: "Waiting for you in the inbox" }),
  ).toHaveAttribute("href", "/");
  await row.getByText("Details").click();
  await expect(
    row.getByRole("table", { name: "What it would do" }),
  ).toContainText("bob@example.com");
  const { reason } = (await approver("GET", `/actions/${id}`)).body as {
    reason: string;
  };
  await expect(row).toContainText(reason);
  await expect(row).toContainText(id);
  await expectAccessible(page);
});

test("Verify audit log says the log is intact, with its counts", async ({
  page,
}) => {
  await page.goto("/timeline");
  let release = () => {};
  await page.route("**/api/audit/verify", async (route) => {
    await new Promise<void>((resolve) => (release = resolve));
    await route.continue();
  });
  await verify(page).click();
  await expect(
    page.getByRole("button", { name: "Verifying…" }),
  ).toHaveAttribute("aria-busy", "true");
  release();
  const ok = page.getByText(
    /^Audit log intact · \d+ events? · \d+ signed checkpoints?$/,
  );
  await expect(ok).toBeFocused();
  await expectAccessible(page);
});

test("a failed check says so, with the first broken link and the first 20 problems", async ({
  page,
}) => {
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
          { length: 25 },
          (_, i) => `${i === 0 ? RLO : ""}checkpoint ${i + 1} is wrong`,
        ),
        warnings: [],
      },
    }),
  );
  await page.goto("/timeline");
  await verify(page).click();
  const failed = page
    .getByRole("alert")
    .filter({ hasText: "The audit log failed its check." });
  await expect(failed).toBeVisible();
  await expect(failed).toContainText(
    "First broken link: event 7: hash does not match the event's content (edited)",
  );
  await expect(failed.getByRole("listitem")).toHaveCount(20);
  await expect(failed).toContainText("checkpoint 20 is wrong");
  await expect(failed).not.toContainText("checkpoint 21 is wrong");
  await expect(failed).toContainText("and 5 more");
  expect(await failed.textContent()).not.toContain(RLO);
  await expectAccessible(page);
});

test("a device warns if the audit log is not the one that it saw, until you accept the new one", async ({
  page,
}) => {
  const other = "The audit log is not the one that this device saw before";
  const kept = () =>
    page.evaluate(() => localStorage.getItem("consent-layer:audit-head"));
  await page.goto("/timeline");
  await expect.poll(kept).toMatch(/^\d+\.[0-9a-f]{64}$/);
  // Off the app: a check that is still on its way would write over the forged one.
  await page.goto("/api/health");
  // As if somebody wrote the log again, with a new chain and a new checkpoint file.
  const forged = `1.${"0".repeat(64)}`;
  await page.evaluate(
    (value) => localStorage.setItem("consent-layer:audit-head", value),
    forged,
  );
  for (const path of ["/", "/timeline"]) {
    await page.goto(path);
    await expect(page.getByText(other)).toBeVisible();
    expect(await kept()).toBe(forged);
  }
  await expectAccessible(page);
  await page.getByRole("button", { name: "Use this log" }).click();
  await expect(page.getByText(other)).toHaveCount(0);
  await page.reload();
  await expect(verify(page)).toBeVisible();
  await expect(page.getByText(other)).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
});

test("Revert asks for a new action that waits in the inbox; nothing is reversed before that", async ({
  page,
}) => {
  const agent = agentName("reverter");
  const undo = { tool: "untrash", params: { id: agent } };
  const id = await proposeHeld({
    agent,
    risk: 2,
    params: { id: agent },
    raw: {
      tool: "trash",
      manifest: TRASH,
    },
  });
  await approve(id);
  await reportResult(id, "done", undo);

  await page.goto("/timeline");
  const row = rowOf(page, agent).last();
  await expect(row).toContainText("done");
  await expectAccessible(page);
  await row.getByRole("button", { name: "Revert mail.trash" }).click();
  // Nothing is in the inbox before a gateway proposes it.
  const state = page.locator(`#revert-${id}`);
  await expect(state).toHaveText("Asked. Waiting for your gateway.");
  await expect(state).toBeFocused();
  await expect(
    page.getByText(
      "You asked to revert mail.trash. Your gateway proposes it next.",
    ),
  ).toBeAttached();
  await expect(row.getByRole("button", { name: /Revert/ })).toHaveCount(0);
  await expectAccessible(page);

  // The gateway proposes the call that it reported.
  const [asked] = (await claimWork()).reverts ?? [];
  expect(asked).toMatchObject({ id, ...undo });
  const revert = (over: object) =>
    proposeHeld({
      agent,
      provenance: "user",
      params: undo.params,
      raw: {
        tool: "untrash",
        manifest: { ...TRASH, action: "mail.untrash" },
        reverts: id,
        ...over,
      },
    });
  const first = await revert({});
  // The page reads again every 5 seconds.
  await expect(rowOf(page, agent)).toHaveCount(2, { timeout: 15_000 });
  const waiting = row.getByRole("link", {
    name: "Revert waiting in the inbox",
  });
  await expect(waiting).toBeVisible();
  await expect(
    page.getByText("The revert of mail.trash waits in the inbox."),
  ).toBeAttached();
  await expect(state).toBeFocused();
  await expect(rowOf(page, agent).first()).toContainText(
    "reverts an earlier action",
  );
  await expectAccessible(page);
  await waiting.click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect(page.getByText(`It reverses action ${id}.`)).toContainText(
    "Revert was pressed in a signed-in browser.",
  );
  await expect(page.getByText("You asked for this.")).toHaveCount(0);

  // Denied: you can ask again, and then it runs.
  expect((await approver("POST", `/actions/${first}/deny`)).status).toBe(200);
  await page.goto("/timeline");
  await expect(row).toContainText("Last revert: denied");
  await row.getByRole("button", { name: "Revert mail.trash" }).click();
  await expect(state).toHaveText("Asked. Waiting for your gateway.");
  await claimWork();
  const second = await revert({});
  await approve(second);
  await reportResult(second, "done");
  await expect(row).toContainText("Reverted", { timeout: 15_000 });
  await expect(row.getByRole("button", { name: /Revert/ })).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
});

test("a revert that no gateway proposes says so, also on an older page", async ({
  page,
}) => {
  await page.clock.install();
  const id = (n: number) => `01K${String(n).padStart(23, "0")}`;
  const real = (
    await approver(
      "GET",
      `/actions/${await proposeHeld({ agent: agentName("silent") })}`,
    )
  ).body as Record<string, unknown>;
  const done = { ...real, status: "done", expires_at: null };
  const old = (state: string, status: string | null = null) => ({
    ...{ ...done, id: id(1), action: "mail.trash" },
    revert: { state, id: null, status },
  });
  let now = old("ready");
  await page.route(
    (url) => url.pathname.startsWith("/api/actions"),
    (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname !== "/api/actions") return route.fulfill({ json: now });
      return route.fulfill({
        json: searchParams.has("after")
          ? [now]
          : Array.from({ length: 50 }, (_, i) => ({ ...done, id: id(99 - i) })),
      });
    },
  );
  await page.goto("/timeline");
  await page.getByRole("button", { name: "Show older" }).click();
  now = old("asked");
  const button = page.getByRole("button", { name: "Revert mail.trash" });
  await button.click();
  const state = page.locator(`#revert-${id(1)}`);
  await expect(state).toHaveText("Asked. Waiting for your gateway.");
  await expect(state).toBeFocused();

  now = old("unanswered");
  await page.clock.runFor(5_000);
  const silent =
    "Your gateway did not propose it. Start your MCP client, then try again.";
  await expect(state).toContainText(silent);
  await expect(page.getByText(`Revert mail.trash. ${silent}`)).toBeAttached();
  await expect(state).toBeFocused();
  await expectAccessible(page);

  now = old("proposed", "pending_approval");
  await button.click();
  await expect(state).toHaveText("Revert waiting in the inbox");
  now = old("proposed", "done");
  await page.clock.runFor(5_000);
  await expect(state).toHaveText("Reverted");
});

test("a Revert that the API refuses says why", async ({ page }) => {
  const agent = agentName("refused");
  const id = await proposeHeld({
    agent,
    risk: 2,
    params: { id: agent },
    raw: { tool: "trash", manifest: TRASH },
  });
  await approve(id);
  await reportResult(id, "done", { tool: "untrash", params: { id: agent } });
  await page.route("**/api/actions/*/revert", (route) =>
    route.fulfill({
      status: 409,
      json: { message: "Cannot revert: the kill switch is on" },
    }),
  );
  await page.goto("/timeline");
  await rowOf(page, agent)
    .getByRole("button", { name: /Revert/ })
    .click();
  const alert = page.getByRole("alert").filter({ hasText: "revert" });
  await expect(alert).toContainText(
    "Couldn't revert mail.trash. Cannot revert: the kill switch is on",
  );
  await expect(alert).toBeFocused();
  await expect(
    rowOf(page, agent).getByRole("button", { name: /Revert/ }),
  ).toBeVisible();
});
