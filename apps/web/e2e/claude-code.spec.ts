import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { z } from "zod";
import {
  approver,
  auditOf,
  clearHeld,
  confirmDelayPolicy,
  pairPhone,
  test,
  ulid,
  virtualAuthenticator,
} from "./helpers";

const reason = z.object({
  hookSpecificOutput: z.object({
    permissionDecision: z.literal("deny"),
    permissionDecisionReason: z.string(),
  }),
});

test("Claude Code waits, blocks, then accepts one approved retry and reports its outcome", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await clearHeld();
  await confirmDelayPolicy();
  await virtualAuthenticator(page);
  await pairPhone(page);
  const cwd = mkdtempSync(join(tmpdir(), "consent-claude-"));
  const config = join(cwd, "consent.config.json");
  writeFileSync(
    config,
    JSON.stringify({
      api_url: process.env.E2E_API_URL,
      policies: [
        { id: "undo-sends", effect: "delay", action: "gmail.send", when: [] },
      ],
    }),
  );
  const session_id = ulid();
  const call = (hook_event_name: string, tool_use_id: string) =>
    new Promise<string>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [
          join(
            import.meta.dirname,
            "../../../packages/gateway/dist/claude-code.js",
          ),
          "--config",
          config,
        ],
        {
          cwd,
          timeout: 20000,
          encoding: "utf8",
          env: {
            NODE_ENV: "test",
            CONSENT_SERVICE_SECRET_FILE: join(
              process.env.E2E_CONFIG_DIR!,
              "service.key",
            ),
          },
        },
        (err, out, stderr) => {
          if (err || stderr) reject(new Error("Hook process failed"));
          else resolve(out.trim());
        },
      );
      child.stdin!.end(
        JSON.stringify({
          hook_event_name,
          session_id,
          tool_use_id,
          cwd,
          tool_name: "Write",
          tool_input: {
            file_path: join(cwd, "example.txt"),
            content: "local test only",
          },
        }),
      );
    });
  // Only events are simulated. No tool writes the proposed file.
  const start = performance.now();
  const output = await call("PreToolUse", "first");
  expect(performance.now() - start).toBeGreaterThanOrEqual(10_000);
  expect(output).not.toContain("local test only");
  const text = reason.parse(JSON.parse(output)).hookSpecificOutput
    .permissionDecisionReason;
  const id = z.string().parse(text.match(/[0-9A-HJKMNP-TV-Z]{26}/)?.[0]);
  await page.goto(`/approvals/${id}`);
  await expect(page.locator("main pre")).toContainText("local test only");
  // A dropped status poll must not leave an approved action labelled as pending.
  await page.route(`**/api/actions/${id}`, (route) => route.abort());
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.locator("main")).toContainText(
    "If Claude Code stopped waiting",
  );
  await expect(page.locator("main pre")).toContainText(
    "waiting for Claude Code",
  );
  if (process.env.SCREENSHOT_DIR)
    await page.screenshot({
      path: `${process.env.SCREENSHOT_DIR}/claude-approved-mobile.png`,
      fullPage: true,
    });
  await page.goto("/timeline");
  await expect(
    page.getByText("waiting for Claude Code", { exact: true }),
  ).toBeVisible();
  expect(await call("PreToolUse", "retry")).toBe("{}");
  expect(await call("PostToolUse", "retry")).toBe("{}");
  expect((await approver("GET", `/actions/${id}`)).body).toMatchObject({
    status: "done",
  });
  const audit = (await auditOf("claude-code")).filter(
    (e) => e.action_id === id,
  );
  expect(audit.map((e) => e.event_type)).toEqual([
    "action.proposed",
    "action.approved",
    "action.executing",
    "action.claimed",
    "action.done",
  ]);
  expect(JSON.stringify(audit)).not.toContain("local test only");
  expect(JSON.stringify(audit)).not.toContain(session_id);
});
