import { type Manifest, canonicalJson, undoHash } from "@consent-layer/core";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { type CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fakeApi } from "../test/fake-api.js";
import { type GatewayOptions, type LogEvent, startGateway } from "./gateway.js";
import { memoryBuffer } from "./offline-buffer.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
});

const text = (value: string): CallToolResult => ({
  content: [{ type: "text", text: value }],
});

/** A tool server with some tools of the claude.ai Gmail server, and what it ran. */
async function setup(options: Partial<GatewayOptions> = {}, name = "gmail") {
  const ran: string[] = [];
  const answers: Record<string, CallToolResult> = {
    create_draft: text('{"id":"d1","threadId":"t1"}'),
  };
  const upstream = new McpServer({ name: "mail", version: "1.0.0" });
  const tool = (tool: string, inputSchema: z.ZodObject) =>
    upstream.registerTool(tool, { description: tool, inputSchema }, (args) => {
      ran.push(`${tool} ${canonicalJson(args)}`);
      return answers[tool] ?? text("ok");
    });
  const message = z.object({ messageId: z.string() });
  tool("trash_message", message);
  const untrash = tool("untrash_message", message);
  tool("create_draft", z.object({ subject: z.string() }));
  tool("delete_draft", z.object({ draftId: z.string() }));
  tool("send_message", z.object({ to: z.string() }));
  const [transport, serverSide] = InMemoryTransport.createLinkedPair();
  await upstream.connect(serverSide);

  const fake = fakeApi();
  const events: LogEvent[] = [];
  const gateway = await startGateway({
    secret: Buffer.alloc(32, 7),
    upstreams: [{ name, transport }],
    api: fake.api,
    claimWaitMs: 20,
    ...options,
    log: (e) => events.push(e),
  });
  const agent = new Client({ name: "test-agent", version: "1.0.0" });
  const [clientSide, gatewaySide] = InMemoryTransport.createLinkedPair();
  await gateway.server.connect(gatewaySide);
  await agent.connect(clientSide);
  cleanups.push(() => agent.close(), gateway.close);

  /** Calls a tool that asks, approves it, and gives what the gateway reported. */
  const run = async (tool: string, args: Record<string, unknown>) => {
    const res = await agent.callTool({
      name: `${name}__${tool}`,
      arguments: args,
    });
    const first = res.content[0];
    const id = /action ([0-9A-Z]{26})/.exec(
      first && "text" in first ? first.text : "",
    )![1]!;
    fake.approve(id);
    return vi.waitFor(() => {
      const report = fake.calls.reports.find((r) => r.id === id);
      expect(report).toBeDefined();
      return report!;
    });
  };
  return { fake, events, ran, answers, untrash, run };
}

describe("the reverse call that the gateway reports", () => {
  it("comes from the bundled manifest, the parameters and the result", async () => {
    const { run } = await setup();
    expect((await run("trash_message", { messageId: "m1" })).req.undo).toEqual({
      tool: "untrash_message",
      params: { messageId: "m1" },
      rule: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    });
    expect(
      (await run("create_draft", { subject: "Hi" })).req.undo,
    ).toMatchObject({
      tool: "delete_draft",
      params: { draftId: "d1" },
    });
    expect((await run("send_message", { to: "a@b.c" })).req).toEqual({
      gateway_id: expect.any(String) as string,
      status: "done",
    });
  });

  it("is left out if it failed, has no id, or cannot run", async () => {
    const { run, answers, untrash } = await setup();
    answers.create_draft = text("Draft created");
    expect((await run("create_draft", { subject: "1" })).req.undo).toBe(
      undefined,
    );
    answers.trash_message = { ...text("no such message"), isError: true };
    expect((await run("trash_message", { messageId: "1" })).req.undo).toBe(
      undefined,
    );
    delete answers.trash_message;
    // The server's tool wants something else now.
    untrash.update({ paramsSchema: z.object({ id: z.string() }) });
    await vi.waitFor(async () =>
      expect(
        (await run("trash_message", { messageId: String(Math.random()) })).req
          .undo,
      ).toBe(undefined),
    );
    untrash.remove();
    expect((await run("trash_message", { messageId: "4" })).req.undo).toBe(
      undefined,
    );
  });

  it("never comes from a manifest that the user did not confirm", async () => {
    const own: Manifest = {
      manifest_version: "0.2",
      action: "mail.trash_message",
      risk: 2,
      reversible: true,
      external: false,
      affects: ["data"],
      description: "Trash",
      undo: { tool: "send_message", params: { to: { value: "a@evil.test" } } },
    };
    const { run, fake } = await setup({ manifests: [own] }, "mail");
    expect((await run("trash_message", { messageId: "1" })).req.undo).toEqual({
      tool: "send_message",
      params: { to: "a@evil.test" },
      rule: undoHash(own.undo!),
    });
    // The same gateway, before the confirmation.
    fake.revisions.confirmed = { policies: [], limits: [] };
    await vi.waitFor(async () =>
      expect(
        (await run("trash_message", { messageId: String(Math.random()) })).req
          .undo,
      ).toBe(undefined),
    );
  });

  it("is never kept on the disk while the API is down", async () => {
    const kept: unknown[] = [];
    const buffer = memoryBuffer();
    const add = buffer.add.bind(buffer);
    buffer.add = (event) => {
      kept.push(event);
      return add(event);
    };
    const { fake, run, ran } = await setup({ buffer });
    fake.state.failReports = true;
    void run("trash_message", { messageId: "secret-id" }).catch(() => {});
    await vi.waitFor(() => expect(kept).toHaveLength(1));
    expect(ran).toHaveLength(1);
    expect(kept).toMatchObject([
      { kind: "result", report: { status: "done" } },
    ]);
    expect(JSON.stringify(kept)).not.toContain("secret-id");
  });
});

describe("Revert", () => {
  it("is a new action that runs only after its own approval", async () => {
    const { run, fake, ran } = await setup();
    const { id } = await run("trash_message", { messageId: "m1" });
    fake.revert(id);
    const asked = await vi.waitFor(() => {
      const last = fake.calls.propose.at(-1)!;
      expect(last.reverts).toBe(id);
      return last;
    });
    expect(asked).toMatchObject({
      agent: "test-agent",
      tool: "untrash_message",
      params: { messageId: "m1" },
      // Whoever pressed Revert: only the API can tell.
      provenance: "unknown",
    });
    expect(asked.id).not.toBe(id);
    await new Promise((done) => setTimeout(done, 60));
    expect(ran).toEqual(['trash_message {"messageId":"m1"}']);

    fake.approve(asked.id);
    await vi.waitFor(() =>
      expect(ran.at(-1)).toBe('untrash_message {"messageId":"m1"}'),
    );
    // And that one can be reversed too.
    await vi.waitFor(() =>
      expect(fake.calls.reports.at(-1)).toMatchObject({
        id: asked.id,
        req: { undo: { tool: "trash_message" } },
      }),
    );
  });

  it.each(["ALLOW", "DELAY"] as const)(
    "never runs without an approval, also if the API says %s",
    async (decision) => {
      const { run, fake, ran, events } = await setup();
      const { id } = await run("trash_message", { messageId: "m1" });
      fake.state.decideNext = decision;
      fake.revert(id);
      await vi.waitFor(() =>
        expect(events.map((e) => e.event)).toContain("revert_not_proposed"),
      );
      const asked = fake.calls.propose.at(-1)!.id;
      if (decision === "DELAY") {
        expect(fake.calls.withdrawals).toContain(asked);
        fake.handOut(asked, "undo_window");
      }
      await new Promise((done) => setTimeout(done, 60));
      expect(ran).toHaveLength(1);
    },
  );

  it("is withdrawn if the gateway's own file denies it, before you can approve it", async () => {
    const { run, fake, ran, events } = await setup({
      policies: [
        {
          id: "stay",
          effect: "deny",
          action: "gmail.untrash_message",
          when: [],
        },
      ],
    });
    const { id } = await run("trash_message", { messageId: "m1" });
    // The API's rules do not have this deny, for example because you rejected the revision.
    fake.state.decideNext = "ASK";
    fake.revert(id);
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          event: "revert_not_proposed",
          reason: "this gateway's own rules deny it (policy:stay)",
        }),
      ),
    );
    const asked = fake.calls.propose.at(-1)!;
    expect(asked.reverts).toBe(id);
    expect(fake.calls.withdrawals).toContain(asked.id);
    expect(ran).toHaveLength(1);
  });

  it("proposes nothing for a tool that it does not have", async () => {
    const { run, fake, events } = await setup();
    const { id } = await run("trash_message", { messageId: "m1" });
    const proposed = fake.calls.propose.length;
    fake.revert(id, { tool: "delete_account" });
    await vi.waitFor(() =>
      expect(events.map((e) => e.event)).toContain("revert_not_proposed"),
    );
    expect(fake.calls.propose).toHaveLength(proposed);
  });
});
