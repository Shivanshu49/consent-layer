import { type Page, expect } from "@playwright/test";
import {
  OWN,
  approver,
  clearHeld,
  cspViolations,
  expectAccessible,
  gateway,
  pairPhone,
  proposeHeld,
  recordCspViolations,
  test,
  ulid,
  virtualAuthenticator,
} from "./helpers";

const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const DELAY = {
  id: "undo-sends",
  effect: "delay",
  action: "gmail.send",
  when: [],
};
const TWO = {
  id: "two-people",
  effect: "ask",
  action: "mail.*",
  when: [],
  people: 2,
};
const statusOf = async (id: string) =>
  ((await approver("GET", `/actions/${id}`)).body as { status: string }).status;
const upload = async (gateway_id: string, policies: unknown[]) => {
  const { status, body } = await gateway("POST", "/policies/revisions", {
    gateway_id,
    policies,
    limits: [],
    ...OWN,
  });
  expect(status).toBe(200);
  return (body as { id: string }).id;
};
const revision = async (page: Page, id: string) => {
  await page.goto("/rules");
  await page.getByRole("button").filter({ hasText: id }).click();
};

test("two people approve an action, and then a change of the rules, each on their own phone", async ({
  page,
  browser,
}) => {
  test.slow();
  await clearHeld();
  // Another spec can have started it: there is one team.
  expect([200, 409]).toContain(
    (await approver("POST", "/team", { name: "Example" })).status,
  );
  const added = await approver("POST", "/team/members", {
    name: "Asha",
    email: `${ulid().toLowerCase()}@example.com`,
    role: "admin",
  });
  expect(added.status).toBe(200);
  const { id: asha } = added.body as { id: string };
  const theirs = await browser.newContext();
  await recordCspViolations(theirs);
  const other = await theirs.newPage();
  try {
    await virtualAuthenticator(page);
    await pairPhone(page);
    await virtualAuthenticator(other);
    await pairPhone(other, asha);

    // The owner alone can make this rule. It counts at once.
    const from = ulid();
    const rule = await upload(from, [DELAY, TWO]);
    await revision(page, rule);
    await expect(page.locator("main")).toContainText(
      "2 different people must approve",
    );
    await button(page, "Confirm revision").click();
    await expect(page.getByText("Revision confirmed.")).toBeVisible();

    const id = await proposeHeld({ agent: `team-${ulid()}`, risk: 2 });
    await page.goto(`/approvals/${id}`);
    await expect(page.locator("main pre")).toContainText("0 of 2 approved");
    await button(page, "Approve").click();
    const mine = "You approved it. It runs after 1 more person approves it.";
    await expect(
      page.locator("main p[tabindex='-1']", { hasText: mine }),
    ).toBeFocused();
    await expect(button(page, "Approve")).toHaveCount(0);
    await expect(button(page, "Deny")).toBeVisible();
    await expectAccessible(page);
    expect(await statusOf(id)).toBe("pending_approval");
    // The same after a reload: no second approval, and nothing went wrong.
    await page.reload();
    await expect(page.getByText(mine)).toBeVisible();
    await expect(button(page, "Approve")).toHaveCount(0);
    await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
    await page.goto("/");
    await expect(page.locator("main")).toContainText("1 of 2 approved: Owner");
    await expectAccessible(page);

    await other.goto(`/approvals/${id}`);
    await expect(other.locator("main pre")).toContainText(
      "1 of 2 approved: Owner",
    );
    await button(other, "Approve").click();
    await expect(other.getByText("Approved. Running…").first()).toBeVisible();
    expect(await statusOf(id)).toBe("executing");
    // The other phone sees it too.
    await expect(page.locator("main")).not.toContainText("1 of 2 approved");

    // Nobody can take the rule away alone.
    const back = await upload(from, [DELAY]);
    await revision(page, back);
    await button(page, "Confirm revision").click();
    await expect(
      page.getByText(
        "Nothing changed yet. It needs the same answer from 1 more person.",
      ),
    ).toBeVisible();
    const now = async () =>
      (await approver("GET", `/policies/revisions/${back}`)).body;
    expect(await now()).toMatchObject({ status: "pending" });
    await revision(other, back);
    await button(other, "Confirm revision").click();
    await expect(other.getByText("Revision confirmed.")).toBeVisible();
    expect(await now()).toMatchObject({ status: "confirmed" });

    // The team's page: the same numbers for everybody, and nothing to press there.
    for (const it of [page, other]) {
      await it.goto("/");
      await it.getByRole("link", { name: "Team", exact: true }).click();
      await expect(
        it.getByRole("heading", { level: 1, name: "Example" }),
      ).toBeVisible();
      const row = it.getByRole("row").filter({ hasText: "Asha" });
      await expect(row).toContainText("admin");
      await expect(row.getByRole("cell").nth(2)).toHaveText("1");
      await expect(it.getByRole("img", { name: /^Questions/ })).toBeVisible();
      await expect(it.locator("main").getByRole("button")).toHaveCount(0);
      await it.getByText("Show as a table").click();
      const days = it.getByRole("table", { name: "Questions each day" });
      await expect(days.getByRole("row")).toHaveCount(31);
      await expect(days.getByRole("row").last()).not.toContainText(/^.* 0$/);
      await expectAccessible(it);
      if (process.env.SCREENSHOT_DIR && it === page)
        await it.screenshot({
          path: `${process.env.SCREENSHOT_DIR}/team-light.png`,
          fullPage: true,
        });
      await it.emulateMedia({ colorScheme: "dark" });
      await expectAccessible(it);
      if (process.env.SCREENSHOT_DIR && it === page)
        await it.screenshot({
          path: `${process.env.SCREENSHOT_DIR}/team-dark.png`,
          fullPage: true,
        });
      await it.emulateMedia({ colorScheme: null });
    }
    expect(await cspViolations(page)).toEqual([]);
    expect(await cspViolations(other)).toEqual([]);
  } finally {
    await approver("POST", `/team/members/${asha}/remove`);
    await theirs.close();
  }
});
