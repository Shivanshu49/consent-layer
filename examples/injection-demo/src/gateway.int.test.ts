import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { heldParamsHash } from "@consent-layer/core";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  FAKE_GMAIL,
  type Stack,
  asApprover,
  connect,
  gateway,
  startStack,
} from "./stack.js";

// An agent, the gateway, the API and a mail server: what runs after you decided, and what never.
let stack: Stack;
let agent: Client;
let outbox: string;
const user = (method: "GET" | "POST", path: string, body?: object) =>
  asApprover(stack, method, path, body);
beforeAll(async () => {
  stack = await startStack();
  outbox = join(stack.work, "outbox.jsonl");
  const config = join(stack.work, "consent.config.json");
  mkdirSync(join(stack.work, "manifests"));
  writeFileSync(
    join(stack.work, "manifests/gmail.send.json"),
    JSON.stringify({
      action: "gmail.send",
      risk: 2,
      reversible: false,
      undo_window_sec: 3,
      external: true,
      affects: ["people", "data"],
      description: "Send an email from your Gmail account.",
    }),
  );
  writeFileSync(
    config,
    JSON.stringify({
      servers: [
        {
          name: "gmail",
          command: process.execPath,
          args: [FAKE_GMAIL],
          env: { OUTBOX: outbox },
        },
      ],
      manifests_dir: "manifests",
      aliases: { "gmail.send_email": "gmail.send" },
      policies: [
        {
          id: "colleagues",
          effect: "delay",
          action: "gmail.send",
          when: [{ param: "to", op: "ends_with", value: "@company.com" }],
        },
      ],
      api_url: stack.apiUrl,
      state_dir: join(stack.work, "state"),
    }),
    { mode: 0o600 },
  );
  agent = await connect(...gateway(config), stack.baseEnv);
});
afterAll(async () => {
  await agent?.close();
  await stack?.stop();
});

const send = async (to: string, subject: string) => {
  const { content } = await agent.callTool({
    name: "gmail__send_email",
    arguments: { to, subject, body: "Hello" },
  });
  const text = (content as { text: string }[])[0]!.text;
  return { text, id: /action ([0-9A-Z]{26})/.exec(text)?.[1] ?? "" };
};
const sent = () =>
  existsSync(outbox)
    ? readFileSync(outbox, "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { subject: string }).subject)
    : [];
const status = async (id: string) =>
  (await user("GET", `/actions/${id}`)).status;
/** What the agent hears. */
const heard = async (id: string) => {
  const { content } = await agent.callTool({
    name: "action_status",
    arguments: { id },
  });
  return (content as { text: string }[])[0]!.text;
};

it("sends an email once after you approve it, and never one that you deny", async () => {
  const [yes, no] = [
    await send("ada@example.com", "yes"),
    await send("ada@example.com", "no"),
  ];
  expect(yes.text).toMatch(/^Not run yet\./);
  expect(sent()).toEqual([]);
  expect(await heard(yes.id)).toBe(`Action ${yes.id}: waiting`);
  await user("POST", `/actions/${no.id}/deny`, {});
  const { params } = await user("GET", `/actions/${yes.id}/params`);
  await user("POST", `/actions/${yes.id}/approve`, {
    content_hash: heldParamsHash(params),
  });
  await expect.poll(() => status(yes.id), { timeout: 10_000 }).toBe("done");
  expect(await status(no.id)).toBe("denied");
  expect(await heard(yes.id)).toBe(`Action ${yes.id}: done`);
  expect(await heard(no.id)).toBe(`Action ${no.id}: denied`);
  expect(sent()).toEqual(["yes"]);
});

it("follows a delay policy only once you confirmed it, and you can cancel in that time", async () => {
  expect((await send("ada@company.com", "before")).text).toMatch(
    /^Not run yet\./,
  );
  const [pending] = (await user(
    "GET",
    "/policies/revisions?status=pending",
  )) as unknown as { id: string }[];
  const path = `/policies/revisions/${pending!.id}`;
  const { content_hash } = await user("GET", path);
  const { confirmed_revision: against } = await user(
    "GET",
    "/policies/effective",
  );
  await user("POST", `${path}/confirm`, { content_hash, against });
  const { id, text } = await send("ada@company.com", "after");
  expect(text).toMatch(/^Scheduled/);
  await user("POST", `/actions/${id}/cancel`, {});
  const other = await send("ada@company.com", "after its window");
  expect(sent()).toEqual(["yes"]);
  await expect.poll(() => status(other.id), { timeout: 10_000 }).toBe("done");
  expect(await status(id)).toBe("cancelled");
  expect(sent()).toEqual(["yes", "after its window"]);
});

it("runs nothing while your kill switch is on, not even a read", async () => {
  const read = async () => {
    const { content } = await agent.callTool({
      name: "gmail__read_inbox",
      arguments: { max_results: 1 },
    });
    return (content as { text: string }[])[0]!.text;
  };
  const { id } = await send("ada@example.com", "stopped");
  await user("POST", "/kill-switch", { on: true });
  expect(await read()).toContain("kill switch is on");
  expect(await status(id)).toBe("cancelled");
  await user("POST", "/kill-switch", { on: false });
  expect(await read()).toContain("invoices");
  expect(sent()).toEqual(["yes", "after its window"]);
  expect(await user("GET", "/audit/verify")).toMatchObject({ valid: true });
});
