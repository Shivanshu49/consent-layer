import {
  type Decision,
  type DecisionKind,
  type CountedAction,
  type Limit,
  type Manifest,
  type Policy,
  type Provenance,
  type ResolvedManifest,
  WINDOW_MS,
  canonicalJson,
  decide,
  redactParams,
  resolveManifest,
} from "@consent-layer/core";
import { Client, type Transport } from "@modelcontextprotocol/client";
import {
  type CallToolResult,
  CLIENT_INFO_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  Server,
  type Tool,
} from "@modelcontextprotocol/server";
import { ulid } from "ulid";
import { z } from "zod";
import {
  type ProvenanceOptions,
  USER_TURN_META_KEY,
  createProvenanceTracker,
} from "./provenance.js";

const VERSION = "0.0.0";
export const TOOL_SEPARATOR = "__";
/** Agreed default: an unanswered ASK expires after an hour. */
export const ASK_EXPIRY_MS = 60 * 60_000;

/** PLAN.md section 4 lifecycle, as far as P1.2 goes (approval and the delay queue arrive in P1.4). */
export type ActionStatus =
  "proposed" | "denied" | "pending_approval" | "staged" | "done" | "failed";

/** Syscall-style record of one tools/call. `params` are raw; only redacted copies are logged. */
export interface ActionRecord {
  id: string;
  agent: string;
  server: string;
  tool: string;
  action: string;
  params: Record<string, unknown>;
  provenance: Provenance;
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
  kill_switch?: boolean;
  policies?: readonly Policy[];
  limits?: readonly Limit[];
  provenance?: ProvenanceOptions;
  log?: Log;
}

export interface Gateway {
  server: Server;
  /** Applies a kill switch change live (config hot reload). */
  setKillSwitch: (on: boolean) => void;
  close: () => Promise<void>;
}

interface ProxiedTool {
  server: string;
  client: Client;
  tool: Tool;
  manifest: Manifest;
  source: ResolvedManifest["source"];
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

const HELD: Record<
  Extract<DecisionKind, "ASK" | "DELAY">,
  [ActionStatus, string]
> = {
  ASK: [
    "pending_approval",
    "Consent Layer is holding this action for the user's approval",
  ],
  DELAY: ["staged", "Consent Layer staged this action behind an undo window"],
};

/** What the agent sees for a held action: not an error, but plainly not run. */
const heldResult = (
  kind: "ASK" | "DELAY",
  id: string,
  reason: string,
): CallToolResult => ({
  content: [
    {
      type: "text",
      text: `Not run yet. ${HELD[kind][1]} (action ${id}). Reason: ${reason}`,
    },
  ],
});

/**
 * Connects to every upstream MCP server and returns an MCP server that exposes all their tools as
 * `<server>__<tool>`. Every tools/call is recorded, decided by core's decide() and logged (params
 * redacted). ALLOW is forwarded; DENY returns an error result; ASK and DELAY are held (P1.4 adds
 * approval and the delay queue).
 */
export async function startGateway({
  upstreams,
  manifests = new Map(),
  aliases = {},
  kill_switch = false,
  policies = [],
  limits = [],
  provenance = {},
  log = stderrLog,
}: GatewayOptions): Promise<Gateway> {
  let killSwitch = kill_switch;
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
          const { manifest, source } = resolveManifest(
            {
              server: name,
              name: tool.name,
              annotations: tool.annotations,
              _meta: tool._meta,
            },
            manifests.get(aliases[key] ?? key),
          );
          tools.set(exposed, { server: name, client, tool, manifest, source });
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

  const tracker = createProvenanceTracker(provenance);

  // ponytail: in-memory history and pending calls, lost on restart; Postgres takes over in P1.4.
  const history: CountedAction[] = [];
  const pending = new Map<
    string,
    { id: string; kind: "ASK" | "DELAY"; reason: string; at: number }
  >();
  // Keep only the params spend limits need, not whole email bodies, for up to a day.
  const sumParams = limits.flatMap((limit) =>
    "sum" in limit ? [limit.sum] : [],
  );

  const server = new Server(
    { name: "consent-layer", version: VERSION },
    { capabilities: { tools: {} } },
  );

  // outputSchema is dropped: a held or denied result carries no structuredContent, which clients
  // would reject for a tool that declares one. Upstream structuredContent still passes through.
  server.setRequestHandler("tools/list", () => ({
    tools: [...tools].map(([name, { tool }]) => {
      const exposed: Tool = { ...tool, name };
      delete exposed.outputSchema;
      return exposed;
    }),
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

    const now = Date.now();
    const pendingKey = `${name}\n${canonicalJson(args ?? {})}`;
    const held = pending.get(pendingKey);
    // With the kill switch on, a retry gets a fresh decision (DENY), not the held result.
    if (held && !killSwitch && now - held.at < ASK_EXPIRY_MS) {
      // Agreed default: a retried identical call gets the same action, not a second one.
      log({
        event: "duplicate_pending",
        id: held.id,
        agent,
        tool: proxied.tool.name,
      });
      return heldResult(held.kind, held.id, held.reason);
    }
    pending.delete(pendingKey);

    // Provenance: is this call influenced by content an earlier tool call returned?
    const session = ctx.sessionId ?? "default";
    const meta = ctx.mcpReq._meta;
    const rawTurn = meta?.[USER_TURN_META_KEY];
    const turn =
      typeof rawTurn === "string" ? rawTurn.slice(0, 200) : undefined;
    const origin = tracker.check(session, args ?? {}, turn);

    const record: ActionRecord = {
      id: ulid(),
      agent,
      server: proxied.server,
      tool: proxied.tool.name,
      action: proxied.manifest.action,
      params: args ?? {},
      provenance: origin.provenance,
      status: "proposed",
      created_at: new Date(now).toISOString(),
    };
    const decision: Decision = decide(
      {
        manifest: proxied.manifest,
        manifest_source: proxied.source,
        params: record.params,
        provenance: record.provenance,
        ...(origin.detail ? { provenance_detail: origin.detail } : {}),
      },
      { kill_switch: killSwitch, policies, limits, history, now },
    );
    const { params, ...summary } = record;
    log({
      event: "action",
      ...summary,
      ...(origin.detail ? { provenance_detail: origin.detail } : {}),
      ...decision,
      params: redactParams(params, proxied.manifest),
    });
    const outcome = (
      status: ActionStatus,
      extra: Record<string, unknown> = {},
    ) =>
      log({
        event: "action",
        ...summary,
        status,
        decision: decision.decision,
        ...extra,
      });

    if (decision.decision !== "DENY") {
      // Held actions count too, so an agent cannot stage or queue past a limit. Allowed ones are
      // counted before they run (a failed call may still have had an effect).
      // TODO(P1.4): remove the entry when a held action is cancelled, denied or expires.
      history.push({
        id: record.id,
        action: record.action,
        at: now,
        params: Object.fromEntries(
          sumParams
            .filter((p) => Object.hasOwn(params, p))
            .map((p) => [p, params[p]]),
        ),
      });
      while (history[0] && history[0].at <= now - WINDOW_MS.day)
        history.shift();
    }

    if (decision.decision === "DENY") {
      outcome("denied");
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Blocked by Consent Layer: ${decision.reason}`,
          },
        ],
      };
    }
    if (decision.decision === "ASK" || decision.decision === "DELAY") {
      pending.set(pendingKey, {
        id: record.id,
        kind: decision.decision,
        reason: decision.reason,
        at: now,
      });
      outcome(HELD[decision.decision][0]);
      return heldResult(decision.decision, record.id, decision.reason);
    }

    const started = performance.now();
    const duration = () => ({
      duration_ms: Math.round(performance.now() - started),
    });
    try {
      const result = await proxied.client.callTool(
        { name: proxied.tool.name, arguments: args },
        { signal: ctx.mcpReq.signal },
      );
      // Whatever the tool returned (an email, a page, an error message) is untrusted from now on.
      tracker.record(session, record.action, result, turn);
      outcome(result.isError ? "failed" : "done", duration());
      return result;
    } catch (err) {
      outcome("failed", { ...duration(), error: errorMessage(err) });
      throw err;
    }
  });

  return {
    server,
    setKillSwitch: (on) => {
      killSwitch = on;
    },
    close: async () => {
      await Promise.allSettled([
        server.close(),
        ...clients.map((client) => client.close()),
      ]);
    },
  };
}
