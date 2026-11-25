import type { Manifest } from "@consent-layer/core";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type LogEvent, type Upstream, startGateway } from "./gateway.js";

const BODY = "Quarterly numbers attached, do not forward";
const API_KEY = "sk-live-do-not-log";

/** In-memory upstream MCP server standing in for a real mail server. */
async function fakeMail(): Promise<Upstream & { upstream: McpServer }> {
  const upstream = new McpServer({ name: "fake-mail", version: "1.0.0" });
  upstream.registerTool(
    "send_email",
    {
      description: "Send an email",
      inputSchema: z.object({
        to: z.string(),
        subject: z.string(),
        body: z.string(),
        api_key: z.string().optional(),
      }),
    },
    ({ to }) => ({ content: [{ type: "text", text: `sent to ${to}` }] }),
  );
  upstream.registerTool("bounce", { description: "Always fails" }, () => ({
    isError: true,
    content: [{ type: "text", text: "mailbox full" }],
  }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await upstream.connect(serverSide);
  return { name: "mail", transport: clientSide, upstream };
}

const gmailSend: Manifest = {
  action: "gmail.send",
  risk: 2,
  reversible: false,
  external: true,
  affects: ["people", "data"],
  params_preview: ["to", "subject", "api_key"],
  description: "Send an email.",
};

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function connect(
  upstreams: Upstream[],
  options: {
    manifests?: Map<string, Manifest>;
    aliases?: Record<string, string>;
  } = {},
) {
  const events: LogEvent[] = [];
  const gateway = await startGateway({
    upstreams,
    ...options,
    log: (e) => events.push(e),
  });
  const agent = new Client({ name: "test-agent", version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await gateway.server.connect(serverSide);
  await agent.connect(clientSide);
  cleanups.push(() => agent.close(), gateway.close);
  return { agent, events, gateway };
}

const sendArgs = {
  to: "aman@x.com",
  subject: "Q3",
  body: BODY,
  api_key: API_KEY,
};

describe("gateway", () => {
  it("exposes upstream tools prefixed by server name, schemas intact", async () => {
    const { agent } = await connect([await fakeMail()]);
    const { tools } = await agent.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "mail__bounce",
      "mail__send_email",
    ]);
    const send = tools.find((t) => t.name === "mail__send_email");
    expect(send?.description).toBe("Send an email");
    expect(Object.keys(send?.inputSchema.properties ?? {}).sort()).toEqual([
      "api_key",
      "body",
      "subject",
      "to",
    ]);
  });

  it("forwards the call and returns the upstream result unchanged", async () => {
    const { agent } = await connect([await fakeMail()]);
    const result = await agent.callTool({
      name: "mail__send_email",
      arguments: sendArgs,
    });
    expect(result.content).toEqual([
      { type: "text", text: "sent to aman@x.com" },
    ]);
    expect(result.isError).toBeFalsy();
  });

  it("logs an ActionRecord when proposed and again when done", async () => {
    const { agent, events } = await connect([await fakeMail()]);
    await agent.callTool({ name: "mail__send_email", arguments: sendArgs });

    const actions = events.filter((e) => e.event === "action");
    expect(actions).toHaveLength(2);
    const [proposed, done] = actions;
    expect(proposed).toMatchObject({
      id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/) as unknown,
      agent: "test-agent",
      server: "mail",
      tool: "send_email",
      action: "mail.send_email",
      provenance: "unknown",
      status: "proposed",
    });
    expect(Number.isNaN(Date.parse(String(proposed?.created_at)))).toBe(false);
    expect(done).toMatchObject({ id: proposed?.id, status: "done" });
    expect(done?.duration_ms).toEqual(expect.any(Number));
    expect(done).not.toHaveProperty("params");
  });

  it("redacts every param when the tool has no local manifest", async () => {
    const { agent, events } = await connect([await fakeMail()]);
    await agent.callTool({ name: "mail__send_email", arguments: sendArgs });
    expect(events[0]?.params).toEqual({
      to: "[redacted]",
      subject: "[redacted]",
      body: "[redacted]",
      api_key: "[redacted]",
    });
  });

  it("shows params_preview params from an aliased local manifest, never the body or a key", async () => {
    const { agent, events } = await connect([await fakeMail()], {
      manifests: new Map([["gmail.send", gmailSend]]),
      aliases: { "mail.send_email": "gmail.send" },
    });
    await agent.callTool({ name: "mail__send_email", arguments: sendArgs });
    expect(events[0]).toMatchObject({
      action: "gmail.send",
      params: {
        to: "aman@x.com",
        subject: "Q3",
        body: "[redacted]",
        api_key: "[redacted]",
      },
    });
    const logged = JSON.stringify(events);
    expect(logged).not.toContain(BODY);
    expect(logged).not.toContain(API_KEY);
  });

  it("records failed when the upstream tool returns isError, and passes the result through", async () => {
    const { agent, events } = await connect([await fakeMail()]);
    const result = await agent.callTool({
      name: "mail__bounce",
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect(events.at(-1)).toMatchObject({
      event: "action",
      tool: "bounce",
      status: "failed",
    });
  });

  it("records failed with the error when the upstream connection is gone", async () => {
    const mail = await fakeMail();
    const { agent, events } = await connect([mail]);
    await mail.upstream.close();
    await expect(
      agent.callTool({ name: "mail__send_email", arguments: sendArgs }),
    ).rejects.toThrow();
    expect(events.at(-1)).toMatchObject({
      status: "failed",
      error: expect.any(String) as unknown,
    });
  });

  it("rejects an unknown tool without an ActionRecord, but logs the attempt redacted", async () => {
    const { agent, events } = await connect([await fakeMail()]);
    await expect(
      agent.callTool({ name: "mail__nope", arguments: { body: BODY } }),
    ).rejects.toThrow(/Unknown tool: mail__nope/);
    expect(events.filter((e) => e.event === "action")).toHaveLength(0);
    const rejected = events.find((e) => e.event === "rejected_unknown_tool");
    expect(rejected).toMatchObject({
      agent: "test-agent",
      tool: "mail__nope",
      params: { body: "[redacted]" },
    });
    expect(Number.isNaN(Date.parse(String(rejected?.ts)))).toBe(false);
    expect(JSON.stringify(events)).not.toContain(BODY);
  });

  it("keeps serving the other upstreams when one fails to start", async () => {
    const broken: Upstream = {
      name: "broken",
      transport: new StdioClientTransport({
        command: "/nonexistent/consent-layer-test-binary",
      }),
    };
    const { agent, events } = await connect([await fakeMail(), broken]);
    const { tools } = await agent.listTools();
    expect(tools.every((t) => t.name.startsWith("mail__"))).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({ event: "upstream_error", server: "broken" }),
    );
  });

  it("refuses to start when an alias points to a missing local manifest", async () => {
    await expect(
      startGateway({
        upstreams: [],
        aliases: { "mail.send_email": "gmail.sned" },
        log: () => undefined,
      }),
    ).rejects.toThrow(/no local manifest "gmail.sned"/);
  });

  it("warns about exposed tool names some clients reject", async () => {
    const upstream = new McpServer({ name: "long", version: "1.0.0" });
    upstream.registerTool("t".repeat(70), { description: "long name" }, () => ({
      content: [],
    }));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await upstream.connect(serverSide);
    const { events } = await connect([{ name: "long", transport: clientSide }]);
    expect(events).toContainEqual(
      expect.objectContaining({ event: "tool_name_warning" }),
    );
  });
});
