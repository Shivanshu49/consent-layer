import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  Server,
  type ToolAnnotations,
  createMcpHandler,
} from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { fakeApi } from "../test/fake-api.js";
import { loadConfig } from "./config.js";
import { type LogEvent, startGateway } from "./gateway.js";
import { upstream } from "./upstream.js";

const KEY = "tilo-test-key";
const ends: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
});

// The names and hints of Tilo's own server (crates/core/tilo-mcp, 2026-12).
const read = { readOnlyHint: true };
const TOOLS: Record<string, ToolAnnotations | undefined> = {
  ...{ tilo_ls: read, tilo_read: read, tilo_view: read, tilo_find: read },
  ...{ tilo_watch: read, tilo_link: read, tilo_do: undefined },
  tilo: { destructiveHint: true },
  tilo_ask: { destructiveHint: false },
  tilo_status: { destructiveHint: false, idempotentHint: true },
};

/** A Tilo server over HTTP that wants a key and writes down the calls that it runs. */
async function tilo() {
  const calls: unknown[] = [];
  const handler = createMcpHandler(() => {
    const server = new Server(
      { name: "tilo", version: "1" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/list", () => ({
      tools: Object.entries(TOOLS).map(([name, annotations]) => ({
        name,
        inputSchema: { type: "object" as const },
        ...(annotations ? { annotations } : {}),
      })),
    }));
    server.setRequestHandler("tools/call", ({ params }) => {
      calls.push([params.name, params.arguments]);
      return { content: [{ type: "text", text: "ok 3f0c" }] };
    });
    return server;
  });
  const http = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (req.headers.authorization !== `Bearer ${KEY}`)
        return res.writeHead(401, { "www-authenticate": "Bearer" }).end();
      const answer = await handler.fetch(
        new Request(`http://127.0.0.1${req.url}`, {
          method: req.method!,
          headers: Object.entries(req.headers).map(([k, v]) => [k, String(v)]),
          ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
        }),
      );
      const body = Buffer.from(await answer.arrayBuffer());
      return res
        .writeHead(answer.status, Object.fromEntries(answer.headers))
        .end(body);
    })();
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  ends.push(() => {
    http.closeAllConnections();
    http.close();
  });
  const { port } = http.address() as AddressInfo;
  return { calls, url: `http://127.0.0.1:${port}/mcp` };
}

/** The gateway with the configuration that docs/tilo.md shows, but for the address. */
async function connect(url: string, key = KEY) {
  const home = mkdtempSync(join(tmpdir(), "consent-tilo-"));
  ends.push(() => rmSync(home, { recursive: true, force: true }));
  const tools = join(home, "consent-layer", "tools");
  mkdirSync(tools, { recursive: true });
  writeFileSync(join(tools, "tilo.key"), key, { mode: 0o600 });
  const doc = readFileSync(
    join(import.meta.dirname, "../../../docs/tilo.md"),
    "utf8",
  );
  const [, shown = ""] = /```json\n([^`]*"url"[^`]*)```/.exec(doc) ?? [];
  const file = join(home, "consent.config.json");
  writeFileSync(file, shown.replace(/https:\/\/[^"]*/, url));
  const env = { XDG_CONFIG_HOME: home };
  const config = await loadConfig(file, env);
  const events: LogEvent[] = [];
  const fake = fakeApi();
  const gateway = await startGateway({
    secret: Buffer.alloc(32, 7),
    upstreams: config.servers.map((server) => upstream(server, home, env)),
    api: fake.api,
    claimWaitMs: 50,
    policies: config.policies,
    log: (event) => events.push(event),
  });
  const agent = new Client({ name: "test-agent", version: "1" });
  const [mine, its] = InMemoryTransport.createLinkedPair();
  await gateway.server.connect(its);
  await agent.connect(mine);
  ends.push(gateway.close, () => agent.close());
  const call = async (name: string, args = {}) => {
    const result = await agent.callTool({ name, arguments: args });
    return (result.content as { text: string }[]).map((c) => c.text).join("");
  };
  return { agent, call, events, fake };
}

describe("Tilo behind the gateway", () => {
  it("runs its reads, and asks before each action", async () => {
    const { calls, url } = await tilo();
    const { call, events, fake } = await connect(url);
    expect(await call("tilo__tilo_ls")).toBe("ok 3f0c");
    expect(await call("tilo__tilo_read", { path: "notes/Todo" })).toBe(
      "ok 3f0c",
    );
    const text = { path: "notes/Todo#add_text", args: { text: "Buy milk" } };
    expect(await call("tilo__tilo_do", text)).toMatch(/^Not run yet\./);
    expect(calls).toEqual([
      ["tilo_ls", {}],
      ["tilo_read", { path: "notes/Todo" }],
    ]);
    const req = fake.calls.propose.at(-1)!;
    expect(events.map((event) => event.params)).toContainEqual({
      path: "notes/Todo#add_text",
      args: "[redacted]",
    });
    expect(JSON.stringify(events)).not.toContain("Buy milk");
    // What Tilo said can be behind the action.
    expect(req.provenance).toBe("untrusted_content");
  });

  it("refuses a delete with the policy of the guide, and asks for several actions", async () => {
    const { calls, url } = await tilo();
    const { call } = await connect(url);
    const path = "notes/Todo#delete";
    expect(await call("tilo__tilo_do", { path })).toMatch(/^Blocked/);
    const both = [{ path: "notes/Todo#open" }, { path }];
    expect(await call("tilo__tilo_do", { calls: both })).toMatch(
      /^Not run yet/,
    );
    expect(calls).toEqual([]);
  });

  it("does not know the older tools that Tilo still answers", async () => {
    const { calls, url } = await tilo();
    const { call } = await connect(url);
    await expect(
      call("tilo__tilo_invoke", { resource: "notes", action: "delete" }),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("with a wrong key: no tools, and the key is in no log", async () => {
    const { url } = await tilo();
    const { agent, events } = await connect(url, "wrong-key");
    expect((await agent.listTools()).tools.map((t) => t.name)).toEqual([
      "action_status",
    ]);
    expect(JSON.stringify(events)).toContain("HTTP 401");
    expect(JSON.stringify(events)).not.toContain("wrong-key");
  });
});
