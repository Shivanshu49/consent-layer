import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

/** A tool server that writes down what really ran. */
const log = (text: string) =>
  appendFileSync(process.env.FIXTURE_LOG!, `${text}\n`);
const server = new McpServer({ name: "fixture", version: "1" });
const inputSchema = z.object({ to: z.string(), wait: z.number().optional() });
const send = async ({ to, wait = 0 }: z.infer<typeof inputSchema>) => {
  log(`started ${to}`);
  await sleep(wait * 1000);
  log(`sent ${to}`);
  return { content: [{ type: "text" as const, text: `sent to ${to}` }] };
};
server.registerTool("send_email", { inputSchema }, send);
// An hour to undo it: a slow machine needs more than the usual two minutes for some tests.
const manifest = {
  ...{ action: "fixture.send_slowly", risk: 2, reversible: false },
  ...{ undo_window_sec: 3600, external: true, affects: ["people"] },
  description: "Sends an email.",
};
server.registerTool(
  "send_slowly",
  { inputSchema, _meta: { "consent-layer/manifest": manifest } },
  send,
);
await server.connect(new StdioServerTransport());
