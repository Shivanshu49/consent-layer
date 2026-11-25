import {
  type Manifest,
  redactParams,
  resolveManifest,
} from "@consent-layer/core";
import { Client, type Transport } from "@modelcontextprotocol/client";
import {
  CLIENT_INFO_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  Server,
  type Tool,
} from "@modelcontextprotocol/server";
import { ulid } from "ulid";
import { z } from "zod";

const VERSION = "0.0.0";
export const TOOL_SEPARATOR = "__";

export type ActionStatus = "proposed" | "done" | "failed";

/** Syscall-style record of one tools/call. `params` are raw; only redacted copies are logged. */
export interface ActionRecord {
  id: string;
  agent: string;
  server: string;
  tool: string;
  action: string;
  params: Record<string, unknown>;
  provenance: "unknown";
  status: ActionStatus;
  created_at: string;
}

export type LogEvent = { event: string } & Record<string, unknown>;
export type Log = (event: LogEvent) => void;

/** JSON lines on stderr: with the stdio transport, stdout is the JSON-RPC channel. */
export const stderrLog: Log = (event) => {
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`,
  );
};

export interface Upstream {
  /** The name the user gave this server in consent.config.json. */
  name: string;
  transport: Transport;
}

export interface GatewayOptions {
  upstreams: Upstream[];
  manifests?: ReadonlyMap<string, Manifest>;
  aliases?: Readonly<Record<string, string>>;
  log?: Log;
}

interface ProxiedTool {
  server: string;
  client: Client;
  tool: Tool;
  manifest: Manifest;
}

// Some MCP clients and model APIs reject other tool names.
const PORTABLE_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ClientInfo = z.object({ name: z.string().min(1).max(100) });

const errorMessage = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** Self-reported by the client and unauthenticated: fine for attribution, not for authorization. */
function agentName(envelope: unknown, legacyClientInfo: unknown): string {
  const fromEnvelope =
    envelope && typeof envelope === "object"
      ? (envelope as Record<string, unknown>)[CLIENT_INFO_META_KEY]
      : undefined;
  const parsed = ClientInfo.safeParse(fromEnvelope ?? legacyClientInfo);
  return parsed.success ? parsed.data.name : "unknown";
}

async function listAllTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

/**
 * Connects to every upstream MCP server and returns an MCP server that exposes all their tools as
 * `<server>__<tool>`. Every tools/call is recorded and logged (params redacted), then forwarded.
 * P1.1: no decision logic yet, everything passes through.
 */
export async function startGateway({
  upstreams,
  manifests = new Map(),
  aliases = {},
  log = stderrLog,
}: GatewayOptions): Promise<{ server: Server; close: () => Promise<void> }> {
  // A typo here would silently drop a local manifest, which may have declared a higher risk.
  for (const [from, to] of Object.entries(aliases)) {
    if (!manifests.has(to))
      throw new Error(`Alias "${from}" -> "${to}": no local manifest "${to}"`);
  }

  const tools = new Map<string, ProxiedTool>();
  const clients: Client[] = [];
  await Promise.all(
    upstreams.map(async ({ name, transport }) => {
      const client = new Client({
        name: "consent-layer-gateway",
        version: VERSION,
      });
      try {
        await client.connect(transport);
        for (const tool of await listAllTools(client)) {
          const exposed = `${name}${TOOL_SEPARATOR}${tool.name}`;
          const key = `${name}.${tool.name}`;
          const { manifest } = resolveManifest(
            {
              server: name,
              name: tool.name,
              annotations: tool.annotations,
              _meta: tool._meta,
            },
            manifests.get(aliases[key] ?? key),
          );
          tools.set(exposed, { server: name, client, tool, manifest });
          if (!PORTABLE_TOOL_NAME.test(exposed)) {
            log({
              event: "tool_name_warning",
              tool: exposed,
              expected: PORTABLE_TOOL_NAME.source,
            });
          }
        }
        clients.push(client);
      } catch (err) {
        // One broken upstream must not take the others down; its tools are simply not offered.
        log({
          event: "upstream_error",
          server: name,
          error: errorMessage(err),
        });
        await client.close().catch(() => undefined);
      }
    }),
  );

  const server = new Server(
    { name: "consent-layer", version: VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler("tools/list", () => ({
    tools: [...tools].map(([name, { tool }]) => ({ ...tool, name })),
  }));

  server.setRequestHandler("tools/call", async (request, ctx) => {
    const { name, arguments: args } = request.params;
    const agent = agentName(ctx.mcpReq.envelope, server.getClientVersion());
    const proxied = tools.get(name);
    if (!proxied) {
      // Not an action (nothing can run), but worth seeing: agents probing for tools.
      log({
        event: "rejected_unknown_tool",
        ts: new Date().toISOString(),
        agent,
        tool: name.slice(0, 200),
        params: redactParams(args),
      });
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Unknown tool: ${name.slice(0, 200)}`,
      );
    }

    const record: ActionRecord = {
      id: ulid(),
      agent,
      server: proxied.server,
      tool: proxied.tool.name,
      action: proxied.manifest.action,
      params: args ?? {},
      provenance: "unknown",
      status: "proposed",
      created_at: new Date().toISOString(),
    };
    const { params, ...summary } = record;
    log({
      event: "action",
      ...summary,
      params: redactParams(params, proxied.manifest),
    });

    const started = performance.now();
    const finish = (status: ActionStatus, error?: string) =>
      log({
        event: "action",
        ...summary,
        status,
        duration_ms: Math.round(performance.now() - started),
        ...(error === undefined ? {} : { error }),
      });

    try {
      const result = await proxied.client.callTool(
        { name: proxied.tool.name, arguments: args },
        { signal: ctx.mcpReq.signal },
      );
      finish(result.isError ? "failed" : "done");
      return result;
    } catch (err) {
      finish("failed", errorMessage(err));
      throw err;
    }
  });

  return {
    server,
    close: async () => {
      await Promise.allSettled([
        server.close(),
        ...clients.map((client) => client.close()),
      ]);
    },
  };
}
