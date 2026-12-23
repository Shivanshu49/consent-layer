import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

/** A tool server that writes down what really ran. */
const log = (text: string) =>
  appendFileSync(process.env.FIXTURE_LOG!, `${text}\n`);
const server = new McpServer({ name: "fixture", version: "1" });
server.registerTool(
  "send_email",
  { inputSchema: z.object({ to: z.string(), wait: z.number().optional() }) },
  async ({ to, wait = 0 }) => {
    log(`started ${to}`);
    await sleep(wait * 1000);
    log(`sent ${to}`);
    return { content: [{ type: "text", text: `sent to ${to}` }] };
  },
);
await server.connect(new StdioServerTransport());
