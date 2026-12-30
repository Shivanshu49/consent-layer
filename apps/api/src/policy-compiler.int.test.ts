import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookConfigSchema, RevisionViewSchema } from "@consent-layer/core";
import { pairPhone, signedInBrowser } from "../test/enrol.js";
import {
  DELAY_SENDS,
  GATEWAY,
  OWN,
  type TestApi,
  startTestApi,
} from "../test/harness.js";
import { run } from "./approve.js";
import { approverClient } from "./approver-client.js";

const path = "/policies/compile";
const sentence = "Never send email outside @mycompany.com";
const policy = {
  id: "no-external-email",
  effect: "deny",
  action: "gmail.send",
  when: [{ param: "to", op: "not_ends_with", value: "@mycompany.com" }],
};
const generate = vi.fn<(sentence: string) => Promise<unknown>>();
let t: TestApi;
beforeAll(async () => {
  t = await startTestApi({ llm: { generate } });
});
beforeEach(async () => {
  await t.reset();
  generate.mockReset().mockResolvedValue(policy);
});
afterAll(() => t.close());

it("returns the exact draft and its meaning without creating a revision", async () => {
  const before = await t.user("GET", "/policies/effective");
  const reply = await t.user("POST", path, { sentence });
  expect(reply).toEqual({
    status: 200,
    body: {
      policy,
      read_back:
        'Block "gmail.send" if any value of "to" does not end with "@mycompany.com". Text comparisons ignore case.',
    },
  });
  expect(generate).toHaveBeenCalledExactlyOnceWith(sentence);
  expect(await t.user("GET", "/policies/effective")).toEqual(before);
  expect((await t.user("GET", "/policies/revisions")).body).toEqual([]);
});

it("requires an approver token bound to the sentence, even for a signed-in owner", async () => {
  const { browser } = await signedInBrowser(t);
  const body = { sentence };
  expect((await t.call("POST", path, body, null)).status).toBe(401);
  expect((await t.call("POST", path, body)).status).toBe(403);
  expect((await browser.fetch("POST", path, body)).status).toBe(403);
  const other = t.tokens.approver("POST", path, { sentence: "Block all" });
  expect((await t.call("POST", path, body, other)).status).toBe(401);
  expect(generate).not.toHaveBeenCalled();
});

it("rejects invalid input before it spends a request", async () => {
  for (const body of [
    { sentence: " " },
    { sentence, save: true },
    { sentence: "x".repeat(1001) },
  ]) {
    expect((await t.user("POST", path, body)).status).toBe(400);
  }
  expect(generate).not.toHaveBeenCalled();
});

it("returns no partial policy or provider details on failure", async () => {
  generate
    .mockResolvedValueOnce({ ...policy, when: [{}] })
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error(sentence));
  for (const status of [502, 422, 503]) {
    const reply = await t.user("POST", path, { sentence });
    expect(reply.status).toBe(status);
    expect(reply.body).not.toHaveProperty("policy");
    expect(JSON.stringify(reply.body)).not.toContain(sentence);
    expect(JSON.stringify(reply.body)).not.toContain(policy.id);
  }
});

it("limits concurrent requests before the provider runs and restores the budget", async () => {
  const draft = () => t.user("POST", path, { sentence });
  const results = await Promise.all(Array.from({ length: 6 }, draft));
  expect(results.map((r) => r.status).sort()).toEqual([
    200, 200, 200, 200, 200, 429,
  ]);
  expect(generate).toHaveBeenCalledTimes(5);
  t.clock.advance(60_000);
  expect((await draft()).status).toBe(200);
});

it("does not send credentials or hidden instructions to the model", async () => {
  for (const text of [
    "Block\nSend",
    "Block \u202eabc",
    "Block sk-" + "x".repeat(32),
    "Block https://dummy:example@example.test",
    'Block "https://dummy:example@example.test"',
    `Never send ${"A".repeat(43)}=.`,
  ]) {
    expect((await t.user("POST", path, { sentence: text })).status).toBe(400);
  }
  expect(generate).not.toHaveBeenCalled();
});

it("keeps a saved delay pending until the paired phone confirms the gateway upload", async () => {
  const phone = await pairPhone(t);
  generate.mockResolvedValueOnce(DELAY_SENDS);
  const file = join(
    mkdtempSync(join(tmpdir(), "consent-draft-")),
    "consent.config.json",
  );
  writeFileSync(file, "{}");
  const answers = ["Delay all Gmail sends", "save"];
  const lines: string[] = [];
  const exit = await run(["compile", "--config", file], {
    interactive: true,
    ask: () => Promise.resolve(answers.shift() ?? ""),
    print: (line) => lines.push(line),
    call: approverClient(t.base, t.approverSecret, t.env.serviceSecret),
  });
  expect(exit).toBe(0);
  expect(lines).toContainEqual(expect.stringContaining("confirm the revision"));
  expect((await t.user("GET", "/policies/revisions")).body).toEqual([]);
  const { policies, limits } = HookConfigSchema.parse(
    JSON.parse(readFileSync(file, "utf8")),
  );
  expect(policies).toEqual([DELAY_SENDS]);
  const revision = RevisionViewSchema.parse(
    (
      await t.call("POST", "/policies/revisions", {
        gateway_id: GATEWAY,
        ...OWN,
        policies,
        limits,
      })
    ).body,
  );
  expect(revision.status).toBe("pending");
  const confirm = `/policies/revisions/${revision.id}/confirm`;
  const { content_hash } = revision;
  const body = await t.reviewed(revision);
  expect((await t.user("POST", confirm, body)).status).toBe(403);
  expect((await t.proposeRaw()).decision).toBe("ASK");
  const step_up = await phone.stepUp(
    "confirm_revision",
    revision.id,
    content_hash,
  );
  const result = await phone.browser.fetch("POST", confirm, {
    ...body,
    step_up,
  });
  expect(result.status).toBe(200);
  const next = await t.proposeRaw({ params: { to: "other@example.test" } });
  expect(next.decision).toBe("DELAY");
  expect(next.rule_id).toBe(`policy:${DELAY_SENDS.id}`);
});
