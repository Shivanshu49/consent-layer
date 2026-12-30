import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type AskedRevert,
  CONFIRMED_TRUST,
  trustKeys,
  undoCall,
  undoHash,
  type ActionStatus,
  type ClaimedAction,
  type Decision,
  IDEMPOTENCY_META_KEY,
  type Limit,
  type Manifest,
  type OwnManifests,
  type OfflineAction,
  type Policy,
  type ProposeRequest,
  type ProposeResponse,
  type EffectivePolicies,
  type PolicySet,
  type ProtectedPaths,
  type Provenance,
  type ReportRequest,
  type ResolvedManifest,
  type ToolDefinition,
  CONTENT_KEY,
  DEFAULT_LEASE_MS,
  DEFAULT_UNDO_WINDOW_SEC,
  MAX_TOOLS,
  MAX_TOOLS_BYTES,
  NO_SUCH_ACTION,
  ToolDefinitionSchema,
  Ulid,
  checksFor,
  decide,
  isStrict,
  ownRules,
  heldDefinition,
  matchesAction,
  redactParams,
  derivedKey,
  manifestForCall,
  canonicalJson,
  storable,
  manifestOf,
  settleManifest,
  stricter,
  toolHash,
  toolMessage,
} from "@consent-layer/core";
import {
  Client,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  type ProgressCallback,
  type Transport,
  ProtocolError as UpstreamAnswer,
} from "@modelcontextprotocol/client";
import {
  type CallToolRequest,
  type CallToolResult,
  CLIENT_INFO_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  Server,
  type ServerContext,
  type Tool,
} from "@modelcontextprotocol/server";
import { ulid } from "ulid";
import { z } from "zod";
import {
  ApiRejectedError,
  ApiUnreachableError,
  type ConsentApi,
} from "./api-client.js";
import { type CircuitOptions, createCircuits } from "./circuits.js";
import { type OfflineBuffer, memoryBuffer } from "./offline-buffer.js";
import { paramsProblem } from "./params.js";
import {
  type ProposalStore,
  hashParams,
  PROPOSALS_KEY,
  sameParams,
  memoryProposalStore,
} from "./proposal-store.js";
import {
  type ProvenanceOptions,
  USER_TURN_META_KEY,
  createProvenanceTracker,
} from "./provenance.js";
import type { Registry } from "./registry.js";
import { type ToolPins, openToolPins } from "./tool-pins.js";

const VERSION = "0.0.0";
export const TOOL_SEPARATOR = "__";
/** Shown to the agent for anything but a read while the API is down. */
export const API_UNREACHABLE =
  "Not run: Consent Layer API unreachable. Only read-only actions run until it is back.";
/** A read of a tool that is new or changed, while nobody can be asked. */
export const TOOL_NOT_REVIEWED =
  "Not run: Consent Layer API unreachable, and the user has not reviewed this tool.";
export const STOPPING = "Not run: Consent Layer is stopping.";
/** Offline reads stop rather than run unrecorded. */
export const OFFLINE_LOG_FULL =
  "Not run: Consent Layer API unreachable, and the offline log is full. Nothing runs until the API is back.";

/**
 * Our own tool, for the agent. Without "__" in its name, so no tool server can have one of that
 * name. The Rust daemon has the same one (daemon/src/tools.rs).
 */
const ACTION_STATUS_TOOL: Tool = {
  name: "action_status",
  description:
    "Shows the status of an action that Consent Layer holds, by the action id that you got. It only reads: it cannot approve or change anything. The answer is one word: waiting (for the user, for its time or for its result), done, failed (it may have run in part: ask the user before you repeat it), denied, cancelled or expired. The user can take an hour or longer, so do not ask in a loop.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "The action id, 26 characters." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};
const ActionStatusArgs = z.strictObject({ id: Ulid });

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
    `${JSON.stringify({ ts: new Date().toISOString(), level: "info", ...event })}\n`,
  );
};

export interface Upstream {
  /** The name the user gave this server in consent.config.json. */
  name: string;
  /** A function makes a new one: then a server that stops is started, or connected to, again. */
  transport: Transport | (() => Transport);
  /** How long one call may take. Default: 60 s. */
  timeoutMs?: number;
  /** The tokens that it gets. If it sends one back, neither the agent nor a log gets it. */
  secrets?: string[];
}

export interface GatewayOptions {
  /** The one it shares with the API. Keys for its records and for content hashes come from it. */
  secret: Buffer;
  upstreams: Upstream[];
  /** The Consent Layer API: decides, holds and schedules actions. */
  api: ConsentApi;
  /** Where offline events wait for the API. Default: in memory. */
  buffer?: OfflineBuffer;
  /** What this gateway proposed and the API holds: only these may run. Default: in memory. */
  proposals?: ProposalStore;
  /** Which tool definitions the user knows, for when the API is down. Default: in memory. */
  toolPins?: ToolPins;
  /** The user's own manifests, uploaded with the rules. Absent: this gateway has none to name. */
  manifests?: OwnManifests["manifests"];
  aliases?: OwnManifests["aliases"];
  kill_switch?: boolean;
  /** Reviewed and revoked tool servers (docs/registry.md). Default: none. */
  registry?: Registry;
  /**
   * The config file's rules. Uploaded to the API as a revision for the approver to confirm; the
   * API decides with its own effective rules (P1.4b). Used directly only where they are stricter
   * (deny and ask policies): beside the API's answer, offline, and before a held action runs.
   */
  policies?: readonly Policy[];
  limits?: readonly Limit[];
  provenance?: ProvenanceOptions;
  /** For the API's summary line only. */
  my_domains?: readonly string[];
  log?: Log;
  /** Identifies this process to the API. Default: a fresh ULID. */
  gatewayId?: string;
  /** Long-poll length for due actions. */
  claimWaitMs?: number;
  /** Health check backoff while the API is unreachable. */
  backoff?: { initialMs: number; maxMs: number };
  /** The same for a tool server that stopped. */
  reconnect?: { initialMs: number; maxMs: number };
  /** When a tool that does not answer gets no more calls for a while. */
  circuit?: CircuitOptions;
  /** How long `close` waits for the calls that run. */
  drainMs?: number;
  /**
   * Built-in deny for path params (`.env*`, `consent.config.json`, these paths). Default: the name
   * rules only, relative to the current directory.
   */
  protectedPaths?: ProtectedPaths;
  /**
   * The re-check of a due action whose rules 1b and 1c did not finish: when to try again (1 s,
   * doubling to 30 s, 22 tries: about nine minutes, inside the API's ten-minute lease). `checks`
   * replaces core's checksFor (tests: checks that do not finish).
   */
  recheck?: {
    firstMs?: number;
    maxMs?: number;
    attempts?: number;
    checks?: typeof checksFor;
  };
}

export interface Gateway {
  server: Server;
  /** Applies a config-file kill switch change live (config hot reload). */
  setKillSwitch: (on: boolean) => void;
  /** The config file's policies or limits changed: upload them as a revision (hot reload). */
  setPolicies: (set: PolicySet) => void;
  close: () => Promise<void>;
}

interface ProxiedTool {
  server: string;
  client: Client;
  tool: Tool;
  definition: ToolDefinition;
  manifest: Manifest;
  source: ResolvedManifest["source"];
  /** What the user knows, or not: any change of the definition changes it. */
  hash: string;
  /** The user has to review this definition: the agent does not see it, and calls wait. */
  held: boolean;
}

interface UpstreamRun {
  result?: CallToolResult;
  err?: unknown;
  status: "done" | "failed";
  error?: string;
  /** The error for the log, without what the tool server said: that can be a parameter. */
  logged?: string;
  /** Nobody knows whether it ran: what the agent is told. */
  lost?: string;
  duration_ms: number;
}

// Some MCP clients and model APIs reject other tool names.
const PORTABLE_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ClientInfo = z.object({ name: z.string().min(1).max(100) });
const EXECUTED_MEMORY = 10_000;
/** Allowed difference between this gateway's clock and the API's. */
const CLOCK_SKEW_MS = 2000;
/** The API holds an action at most this long (ASK expiry up to 7 days). */
const MAX_HOLD_MS = 7 * 86_400_000;
const RECORD_MARGIN_MS = 86_400_000;
const CALL_TIMEOUT_MS = 60_000;

// Text that Postgres cannot store would be refused each time that it is sent.
const errorText = (err: unknown) =>
  storable(err instanceof Error ? err.message : String(err));

/** False for params that nobody can hash: you could not approve exactly what will run. */
const hasOneForm = (params: unknown) => {
  try {
    return canonicalJson(params ?? {}) !== "";
  } catch {
    return false;
  }
};

/** How a remote server that restarted answers. It can also mean that it refuses this one call. */
const unknownSession = (err: unknown) =>
  err instanceof SdkHttpError && (err.status === 404 || err.status === 400);

/** Closes the connection, for a new one, if the server does not know it any more. */
const checkSession = (client: Client) =>
  client
    .ping({ timeout: 10_000 })
    .catch((err: unknown) => (unknownSession(err) ? client.close() : undefined))
    .catch(() => undefined);

/** The request cannot have reached the server, or the server refused it before it ran anything. */
const neverRan = (err: unknown) =>
  (err as Error | null)?.message === "Not connected" ||
  (err instanceof SdkHttpError &&
    err.status !== undefined &&
    err.status >= 400 &&
    err.status < 500 &&
    err.status !== 408) ||
  /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/.test(
    String(
      ((err as Error | null)?.cause as { code?: unknown } | undefined)?.code,
    ),
  );

/** Self-reported by the client and unauthenticated: fine for attribution, not for authorization. */
function agentName(envelope: unknown, legacyClientInfo: unknown): string {
  const fromEnvelope =
    envelope && typeof envelope === "object"
      ? (envelope as Record<string, unknown>)[CLIENT_INFO_META_KEY]
      : undefined;
  const parsed = ClientInfo.safeParse(fromEnvelope ?? legacyClientInfo);
  return parsed.success ? parsed.data.name : "unknown";
}

/** Every page (the SDK stops at 64). `refresh`: ask the server again, not the SDK's cache. */
const listAllTools = async (client: Client): Promise<Tool[]> =>
  (await client.listTools(undefined, { cacheMode: "refresh" })).tools;

const textResult = (text: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {}),
});

/** What the agent sees for a held action: not an error, but plainly not run (yet). */
function heldResult(
  status: ActionStatus,
  id: string,
  reason: string,
  executeAt: string | null,
): CallToolResult {
  return textResult(
    status === "staged"
      ? `Scheduled (action ${id}): Consent Layer runs this after an undo window${executeAt ? `, at ${executeAt},` : ""} unless the user cancels it. Reason: ${reason}`
      : `Not run yet. Consent Layer is holding this action for the user's approval (action ${id}). Reason: ${reason}`,
  );
}

const blocked = (reason: string) =>
  textResult(`Blocked by Consent Layer: ${reason}`, true);

/**
 * Connects to every upstream MCP server and returns an MCP server that exposes all their tools as
 * `<server>__<tool>`. Every tools/call is proposed to the Consent Layer API, which decides it and
 * records it (params redacted in every log). ALLOW runs now; DENY is an error result; ASK and
 * DELAY are held by the API, and this gateway runs them when they come due (long-poll). While the
 * API is unreachable only reads run, and what happened is replayed once it is back.
 */
export async function startGateway({
  upstreams,
  secret,
  api,
  buffer = memoryBuffer(),
  proposals = memoryProposalStore(),
  toolPins,
  manifests,
  aliases,
  kill_switch = false,
  registry,
  policies: initialPolicies = [],
  limits: initialLimits = [],
  provenance = {},
  my_domains = [],
  log = stderrLog,
  gatewayId = ulid(),
  claimWaitMs = 25_000,
  backoff = { initialMs: 1000, maxMs: 30_000 },
  reconnect = { initialMs: 1000, maxMs: 60_000 },
  circuit,
  drainMs = 10_000,
  protectedPaths = { base_dir: process.cwd(), home_dir: homedir(), paths: [] },
  recheck: {
    firstMs: recheckFirstMs = 1000,
    maxMs: recheckMaxMs = 30_000,
    attempts: recheckAttempts = 22,
    checks: recheckChecks = checksFor,
  } = {},
}: GatewayOptions): Promise<Gateway> {
  const contentKey = derivedKey(secret, CONTENT_KEY);
  // Each token as it is, and as JSON writes it.
  const secrets = upstreams
    .flatMap((it) => it.secrets ?? [])
    .flatMap((token) => [token, JSON.stringify(token).slice(1, -1)]);
  const hide = (text: string) =>
    secrets.reduce((out, token) => out.replaceAll(token, "[redacted]"), text);
  /** `value`, from a tool server, without a token of ours, also not as a key or a number. */
  const scrub = <T>(value: T): T => {
    const text = secrets.length > 0 ? (JSON.stringify(value) ?? "") : "";
    if (hide(text) === text) return value;
    const clean = JSON.stringify(value, (_, it: unknown) => {
      if (typeof it === "string") return hide(it);
      if (typeof it === "number")
        return hide(String(it)) === String(it) ? it : "[redacted]";
      if (typeof it !== "object" || it === null || Array.isArray(it)) return it;
      return Object.fromEntries(
        Object.entries(it).map(([key, inner]) => [hide(key), inner]),
      );
    });
    return JSON.parse(clean) as T;
  };
  // The status says why a server refused: its own text is often empty for a wrong key.
  const errorMessage = (err: unknown) =>
    hide(
      err instanceof SdkHttpError && err.status !== undefined
        ? `HTTP ${err.status}: ${errorText(err)}`
        : errorText(err),
    ).slice(0, 300);
  /** For the log, without what a tool server said: that can be a parameter of a call. */
  const serverError = (err: unknown) =>
    err instanceof UpstreamAnswer
      ? `The tool server answered with error ${err.code}`
      : err instanceof SdkHttpError && err.status !== undefined
        ? `HTTP ${err.status}`
        : errorMessage(err);
  const proposalsKey = derivedKey(secret, PROPOSALS_KEY);
  const own: OwnManifests = {
    ...(manifests ? { manifests } : {}),
    ...(aliases ? { aliases } : {}),
  };
  const pins = toolPins ?? (await openToolPins());
  const tools = new Map<string, ProxiedTool>();
  /** Counts the lists read from each server: an API answer about an older one is ignored. */
  const lists = new Map<string, number>();
  /** What this gateway says about a call: its manifest, as strict as the registry's reviewers. */
  const claimed = (
    proxied: ProxiedTool,
    params: Record<string, unknown>,
  ): Manifest => {
    const manifest = manifestForCall(proxied, params);
    const reviewed = registry?.state(proxied.server).tools ?? {};
    const theirs = Object.hasOwn(reviewed, proxied.tool.name)
      ? reviewed[proxied.tool.name]
      : undefined;
    if (!theirs) return manifest;
    // Only your own manifest can say less than they do: one that is in your folder now, and that
    // you confirmed.
    const now = manifestOf(
      { ...proxied.tool, server: proxied.server },
      effective,
    );
    const yours =
      proxied.source === "local" &&
      now.source === "local" &&
      effective?.manifests?.some((m) => m.action === now.manifest.action);
    return yours ? manifest : stricter(theirs, manifest);
  };
  /** What counts for a call here, as the API works it out (core settleManifest). */
  const counted = (
    proxied: ProxiedTool,
    params: Record<string, unknown>,
    confirmed: OwnManifests = {},
  ) =>
    settleManifest(
      { ...proxied.tool, server: proxied.server },
      claimed(proxied, params),
      confirmed,
      params,
    );
  const toolsOf = (server: string) =>
    [...tools.values()].filter((t) => t.server === server);

  /** Reads a server's tools and replaces the ones it had. */
  const loadTools = async (name: string, client: Client) => {
    const listed = scrub(await listAllTools(client));
    const now = new Map<string, ProxiedTool>();
    let bytes = 0;
    let refused = 0;
    for (const tool of listed) {
      const exposed = `${name}${TOOL_SEPARATOR}${tool.name}`;
      let definition: ToolDefinition;
      let hash: string;
      try {
        definition = ToolDefinitionSchema.parse({
          ...tool,
          outputSchema: undefined,
        });
        const text = toolMessage(definition);
        if (now.size >= MAX_TOOLS)
          throw new Error(`The server has more than ${MAX_TOOLS} tools`);
        bytes += Buffer.byteLength(text);
        if (bytes > MAX_TOOLS_BYTES)
          throw new Error("The server's definitions are too long together");
        hash = toolHash(definition);
      } catch (err) {
        // Nobody could review it, so no agent gets it.
        if (++refused > 20) continue;
        log({
          event: "tool_refused",
          level: "warn",
          server: name,
          tool: String(tool.name).slice(0, 200),
          error: errorMessage(err),
        });
        continue;
      }
      const { manifest, source } = manifestOf({ ...tool, server: name }, own);
      now.set(exposed, {
        server: name,
        client,
        tool,
        definition,
        manifest,
        source,
        hash,
        held: true,
      });
      if (!PORTABLE_TOOL_NAME.test(exposed))
        log({
          event: "tool_name_warning",
          tool: exposed,
          expected: PORTABLE_TOOL_NAME.source,
        });
    }
    if (refused > 20)
      log({
        event: "tool_refused",
        level: "warn",
        server: name,
        more: refused - 20,
      });
    // Until the API answers: what it said last, and nothing of a server that it never answered for.
    const known = pins.get(name) ?? {};
    for (const t of now.values()) t.held = known[t.tool.name] !== t.hash;
    for (const [exposed, { server }] of tools)
      if (server === name) tools.delete(exposed);
    for (const [exposed, tool] of now) tools.set(exposed, tool);
    lists.set(name, (lists.get(name) ?? 0) + 1);
  };

  const closing = new AbortController();
  /** The servers that answer now. */
  const connected = new Map<string, Client>();
  /** Servers whose list changed while the gateway starts; read again once it has. */
  let onListChanged = (name: string, client: Client) => {
    early.set(name, client);
  };
  const early = new Map<string, Client>();
  /** After a server is there again: its tools go to the API and to the agent. */
  let onConnected: (name: string) => void = () => undefined;
  /** A revoked server has no tools here, and never starts. */
  const refuseRevoked = (name: string) => {
    const { revoked } = registry?.state(name) ?? {};
    if (!revoked) return;
    for (const [exposed, { server }] of tools)
      if (server === name) tools.delete(exposed);
    throw new Error(revoked);
  };
  const connectTo = async ({ name, transport }: Upstream) => {
    const client: Client = new Client(
      { name: "consent-layer-gateway", version: VERSION },
      {
        listChanged: {
          tools: {
            autoRefresh: false,
            onChanged: () => onListChanged(name, client),
          },
        },
      },
    );
    try {
      refuseRevoked(name);
      await client.connect(
        typeof transport === "function" ? transport() : transport,
      );
      await loadTools(name, client);
      // It can be revoked while it starts.
      refuseRevoked(name);
    } catch (err) {
      await client.close().catch(() => undefined);
      throw err;
    }
    connected.set(name, client);
    return client;
  };
  /** Connects, and again whenever the server stops, each time after a longer wait. */
  const keepConnected = async (upstream: Upstream) => {
    const { name, transport } = upstream;
    let delay = reconnect.initialMs;
    let since = Date.now();
    /** Also for the first try: the gateway starts with the servers that are there. */
    const attempt = async () => {
      since = Date.now();
      try {
        const client = await connectTo(upstream);
        client.onclose = () => {
          if (connected.get(name) !== client) return;
          connected.delete(name);
          if (closing.signal.aborted) return;
          log({ event: "upstream_stopped", level: "error", server: name });
          // One that ran for a while and stopped starts again soon.
          if (Date.now() - since > reconnect.maxMs) delay = reconnect.initialMs;
          void again();
        };
        return true;
      } catch (err) {
        // One broken upstream must not take the others down: its tools are simply not offered.
        log({
          event: "upstream_error",
          level: "error",
          server: name,
          error: serverError(err),
        });
        return false;
      }
    };
    const again = async () => {
      if (typeof transport !== "function") return;
      for (;;) {
        log({ event: "upstream_retry", server: name, retry_in_ms: delay });
        await sleep(delay, undefined, { signal: closing.signal }).catch(
          () => undefined,
        );
        if (closing.signal.aborted) return;
        delay = Math.min(delay * 2, reconnect.maxMs);
        if (await attempt()) break;
      }
      // Closed while it started: nobody else stops it.
      if (closing.signal.aborted) {
        await connected.get(name)?.close();
        return;
      }
      log({ event: "upstream_connected", server: name });
      onConnected(name);
    };
    if (!(await attempt())) void again();
  };
  await Promise.all(upstreams.map(keepConnected));
  const circuits = createCircuits(circuit);
  const timeoutOf = new Map(
    upstreams.map((u) => [u.name, u.timeoutMs ?? CALL_TIMEOUT_MS]),
  );
  const tracker = createProvenanceTracker(provenance);

  // --- connection to the API --------------------------------------------------------------------

  let killSwitch = kill_switch;
  /** The API's own switch, as last reported: still honoured while the API is unreachable. */
  let apiKillSwitch = false;
  let online = true;
  /** The file switch turned on; held actions must be cancelled as soon as the API answers. */
  let cancelHeldPending = kill_switch;
  const executed = new Set<string>();
  let policies: readonly Policy[] = initialPolicies;
  let limits: readonly Limit[] = initialLimits;
  /** The API's effective rules, as last read: the re-check falls back to these. */
  let effective: EffectivePolicies | undefined;

  /** Uploads the config's rules as a revision (a no-op if unchanged) and reads the effective ones. */
  const syncPolicies = async () => {
    const revision = await api.uploadRevision({
      gateway_id: gatewayId,
      policies: [...policies],
      limits: [...limits],
      ...own,
    });
    effective = await api.effectivePolicies();
    log({
      event: "policies_synced",
      revision: revision.id,
      status: revision.status,
      confirmed_revision: effective.confirmed_revision,
      pending_revisions: effective.pending_revisions,
      ...(revision.status === "pending"
        ? {
            message:
              "Stricter rules apply now; looser ones (removed denies, raised limits, new delays) wait for the approver to confirm this revision.",
          }
        : {}),
    });
  };

  /** The review that waits for each server, as last logged. */
  const reviews = new Map<string, string | null>();
  /** Tells the API what a server offers now, and learns which tools wait for the user. */
  const syncTools = async (name: string) => {
    const list = lists.get(name);
    const offered = toolsOf(name);
    let answer;
    try {
      answer = await api.uploadTools({
        gateway_id: gatewayId,
        server: name,
        tools: offered.map((t) => t.definition),
      });
    } catch (err) {
      if (!(err instanceof ApiRejectedError) && !(await api.health()))
        throw err;
      // Only this list fails: nothing of it is reviewed, and the other servers go on.
      if (reviews.get(name) !== "refused")
        log({
          event: "tools_refused",
          level: "error",
          server: name,
          error: errorMessage(err),
        });
      reviews.set(name, "refused");
      for (const t of offered)
        t.held = pins.get(name)?.[t.tool.name] !== t.hash;
      announce();
      return;
    }
    const held = new Set(answer.held);
    // Also if the list was read again meanwhile: the API knows these definitions now.
    const before = pins.get(name) ?? {};
    await pins
      .set(
        name,
        Object.fromEntries(
          offered
            // Of a tool that changed only the name stays known: no hash is empty.
            .filter(
              (t) =>
                !held.has(t.tool.name) || Object.hasOwn(before, t.tool.name),
            )
            .map((t) => [t.tool.name, held.has(t.tool.name) ? "" : t.hash]),
        ),
      )
      .catch((err: unknown) =>
        log({
          event: "tool_pins_not_saved",
          level: "error",
          error: errorMessage(err),
        }),
      );
    // That newer list gets its own answer.
    if (lists.get(name) !== list) return;
    if (answer.review && answer.review !== reviews.get(name))
      log({
        event: "tools_held",
        level: "warn",
        server: name,
        review: answer.review,
        tools: held.size,
        message:
          "New or changed tools wait for the user's review. Until then the agent does not see what the server says about them, and each call waits for approval.",
      });
    reviews.set(name, answer.review);
    for (const t of offered) t.held = held.has(t.tool.name);
    announce();
  };
  /** Proposals sent whose answer is not recorded yet: a claim for one waits for it. */
  const inflight = new Map<string, Promise<unknown>>();
  /** What `close` waits for: calls that run, and the reports of how they ended. */
  const running = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>): Promise<T> => {
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    running.add(settled);
    void settled.then(() => running.delete(settled));
    return work;
  };
  /** Stops the running claim loop's long-poll (kill switch on). */
  let stopClaiming: AbortController | undefined;
  let claiming = false;
  let recovering = false;

  const markDown = (err: unknown) => {
    if (online) {
      online = false;
      log({
        event: "api_unreachable",
        level: "error",
        error: errorMessage(err),
      });
    }
    if (!recovering) void recover();
  };

  /** Health check with exponential backoff; once the API answers, catch it up and resume. */
  const recover = async () => {
    recovering = true;
    try {
      let delay = backoff.initialMs;
      while (!closing.signal.aborted) {
        try {
          await sleep(delay, undefined, { signal: closing.signal });
        } catch {
          return;
        }
        if (await api.health()) {
          try {
            await syncWithApi();
            online = true;
            log({ event: "api_reachable", buffered: buffer.entries.length });
            startClaiming();
            return;
          } catch (err) {
            log({ event: "api_sync_failed", error: errorMessage(err) });
          }
        }
        delay = Math.min(delay * 2, backoff.maxMs);
      }
    } finally {
      recovering = false;
    }
  };

  /** Kill switch first, then the offline backlog, all before anything can be claimed. */
  const syncWithApi = async () => {
    await syncPolicies();
    await Promise.all([...lists.keys()].map(syncTools));
    if (cancelHeldPending) {
      const res = await api.cancelHeld();
      cancelHeldPending = false;
      log({ event: "held_actions_cancelled", ...res });
    }
    let batchSize = 100;
    await buffer.drain(async (pending) => {
      const first = pending[0];
      if (!first) return 0;
      try {
        if (first.kind === "action") {
          const batch: OfflineAction[] = [];
          for (const e of pending) {
            if (e.kind !== "action" || batch.length === batchSize) break;
            batch.push(e.action);
          }
          await api.replay(gatewayId, batch).catch((err: unknown) => {
            if (!(err instanceof ApiRejectedError) || batch.length === 1)
              throw err;
            // One by one now: the one that the API refuses must not take the others with it.
            batchSize = batch.length = 1;
            return api.replay(gatewayId, batch);
          });
          return batch.length;
        }
        if (first.kind === "result") await api.report(first.id, first.report);
        else await api.withdraw(first.id);
      } catch (err) {
        // Refused (already finished, not found): nothing left to do for it.
        if (!(err instanceof ApiRejectedError)) throw err;
        log({
          event: "replay_refused",
          kind: first.kind,
          error: errorMessage(err),
        });
      }
      return 1;
    });
  };

  const report = async (id: string, req: ReportRequest) => {
    try {
      await api.report(id, req);
    } catch (err) {
      if (err instanceof ApiRejectedError) {
        log({ event: "report_refused", id, error: errorMessage(err) });
        return;
      }
      // Without the reverse call: params are never written to a disk in clear.
      const { gateway_id, status, error } = req;
      const kept = { gateway_id, status, ...(error ? { error } : {}) };
      if (!(await buffer.add({ kind: "result", id, report: kept })))
        log({
          event: "offline_event_lost",
          level: "error",
          id,
          kind: "result",
        });
      markDown(err);
    }
  };

  /**
   * What the API keeps for the Revert button: the call that reverses one that is done. None if it
   * cannot run as it is, so that nobody approves a revert that fails.
   */
  const undoFor = (
    proxied: ProxiedTool,
    params: Record<string, unknown>,
    { status, result }: UpstreamRun,
  ): Pick<ReportRequest, "undo"> => {
    if (status !== "done" || !result) return {};
    // Only what the user confirmed, or ours.
    const { manifest } = manifestOf(
      { ...proxied.tool, server: proxied.server },
      effective,
    );
    const undo = undoCall(manifest, params, result);
    const reverse =
      undo && tools.get(`${proxied.server}${TOOL_SEPARATOR}${undo.tool}`);
    if (
      !manifest.undo ||
      !reverse ||
      !hasOneForm(undo.params) ||
      paramsProblem(reverse.tool.inputSchema, undo.params)
    )
      return {};
    return { undo: { ...undo, rule: undoHash(manifest.undo) } };
  };

  // --- running actions ------------------------------------------------------------------------

  /**
   * Runs one call upstream with its idempotency key; returns the result and how it ended. Never
   * twice: a server may ignore the key, so a call without an answer is the agent's to repeat.
   */
  const runUpstream = async (
    proxied: ProxiedTool,
    args: Record<string, unknown>,
    idempotencyKey: string,
    options: { signal?: AbortSignal; onprogress?: ProgressCallback } = {},
  ): Promise<UpstreamRun> => {
    const started = performance.now();
    const duration = () => Math.round(performance.now() - started);
    const timeout = timeoutOf.get(proxied.server) ?? CALL_TIMEOUT_MS;
    const key = `${proxied.server}${TOOL_SEPARATOR}${proxied.tool.name}`;
    try {
      const result = await (
        connected.get(proxied.server) ?? proxied.client
      ).callTool(
        {
          name: proxied.tool.name,
          arguments: args,
          _meta: { [IDEMPOTENCY_META_KEY]: idempotencyKey },
        },
        { timeout, ...options },
      );
      circuits.answered(key);
      return {
        result: scrub(result),
        status: result.isError ? ("failed" as const) : ("done" as const),
        duration_ms: duration(),
      };
    } catch (err) {
      const code = err instanceof SdkError ? err.code : undefined;
      let unknown: string | undefined;
      const noAnswer = () => {
        const pause = circuits.failed(key);
        if (pause > 0)
          log({
            event: "circuit_open",
            level: "error",
            server: proxied.server,
            tool: proxied.tool.name,
            pause_ms: pause,
          });
      };
      if (options.signal?.aborted) {
        unknown = "The agent stopped waiting";
        // Many clients wait as long as we do, and give up first. That is no answer either.
        if (duration() >= timeout / 2) noAnswer();
      }
      // The server said no: it is there.
      else if (err instanceof UpstreamAnswer) circuits.answered(key);
      else {
        if (unknownSession(err)) void checkSession(proxied.client);
        noAnswer();
        if (code === SdkErrorCode.RequestTimeout)
          unknown = `No answer from the tool in ${timeout / 1000} seconds`;
        else if (code === SdkErrorCode.ConnectionClosed)
          unknown = "The tool server stopped before it answered";
        else if (!neverRan(err))
          unknown = `The tool server gave no answer that we can read (${errorMessage(err).slice(0, 150)})`;
      }
      const lost = unknown && `${unknown}. It may have run.`;
      if (err instanceof Error) {
        err.message = hide(err.message);
        if ("data" in err) err.data = scrub(err.data);
      }
      return {
        err,
        ...(lost ? { lost } : {}),
        status: "failed" as const,
        error: lost ?? errorMessage(err),
        logged: unknown
          ? `${unknown.split(" (")[0]}. It may have run.`
          : err instanceof UpstreamAnswer
            ? "The tool server refused the call"
            : "The call did not reach the tool server",
        duration_ms: duration(),
      };
    }
  };

  /**
   * A due action whose re-check did not finish: it stays as it is (nothing reported) and is
   * checked again after 1 s, 2 s, 4 s, ... (at most 30 s apart) for about nine minutes, inside the
   * API's ten-minute lease. Logged at warn, never as forged.
   */
  const recheckLater = (
    claimed: ClaimedAction,
    claimedAt: number,
    attempt: number,
    why: string,
  ) => {
    const delayMs = Math.min(recheckFirstMs * 2 ** attempt, recheckMaxMs);
    const last = attempt + 1 >= recheckAttempts;
    log({
      event: "recheck_unfinished",
      level: "warn",
      id: claimed.id,
      server: claimed.server,
      tool: claimed.tool,
      reason: why,
      attempt: attempt + 1,
      ...(last
        ? { detail: "giving up: the API marks it failed when its lease ends" }
        : { retry_in_ms: delayMs }),
    });
    if (last) return;
    setTimeout(() => {
      if (closing.signal.aborted) return;
      inOrder(claimed, claimedAt, attempt + 1);
    }, delayMs).unref();
  };

  /** One after the other for each server, so that a slow one does not hold up the rest. */
  const queues = new Map<string, Promise<unknown>>();
  const inOrder = (claimed: ClaimedAction, claimedAt: number, attempt = 0) => {
    const next = (queues.get(claimed.server) ?? Promise.resolve())
      .then(() => executeClaimed(claimed, claimedAt, attempt))
      .catch((err: unknown) =>
        log({
          event: "execution_failed",
          level: "error",
          id: claimed.id,
          error: errorMessage(err),
        }),
      );
    queues.set(claimed.server, track(next));
  };

  /**
   * An action that came due (undo window over, or approved). It runs at most once, and only if
   * this gateway proposed it exactly so, its own rules still allow it, and it came due the way it
   * should: a staged action through one of this gateway's delay policies and a full undo window,
   * a held one through the approver. Anything else was proposed or released by someone holding
   * the gateway's secret, not by this gateway: refused.
   */
  let leaseMs = DEFAULT_LEASE_MS;
  const executeClaimed = async (
    claimed: ClaimedAction,
    claimedAt: number,
    attempt = 0,
  ) => {
    const key = claimed.idempotency_key;
    const refuse = async (reason: string, detail?: string) => {
      log({
        event: "execution_refused",
        level: "error",
        id: claimed.id,
        server: claimed.server,
        tool: claimed.tool,
        reason,
        ...(detail ? { detail } : {}),
      });
      await proposals.delete(claimed.id);
      await report(claimed.id, {
        gateway_id: gatewayId,
        status: "failed",
        error: (detail ? `${reason}: ${detail}` : reason).slice(0, 300),
      });
    };
    const forged = (detail: string) =>
      refuse("forged or unknown action", detail);
    if (executed.has(key)) {
      log({
        event: "execution_refused",
        id: claimed.id,
        reason: "already ran",
      });
      return;
    }
    if (closing.signal.aborted)
      return refuse("the gateway stopped before its turn");
    if (killSwitch || apiKillSwitch) return refuse("kill switch is on");
    // The API gives up on it at the end of its lease: never run it after that.
    const timeout = timeoutOf.get(claimed.server) ?? CALL_TIMEOUT_MS;
    if (timeout >= leaseMs)
      return refuse(
        "EXECUTION_LEASE_SEC of the API must be longer than timeout_sec of the server",
      );
    const late = () => Date.now() + timeout > claimedAt + leaseMs;
    if (late()) return refuse("it waited too long for its turn");
    await inflight.get(claimed.id);
    const record = proposals.get(claimed.id);
    if (!record) return forged("this gateway did not propose it");
    if (
      record.server !== claimed.server ||
      record.tool !== claimed.tool ||
      !sameParams(record, claimed.params, proposalsKey)
    )
      return forged("it differs from what this gateway proposed");
    const proxied = tools.get(
      `${claimed.server}${TOOL_SEPARATOR}${claimed.tool}`,
    );
    if (!proxied) return refuse("tool not available on this gateway");
    // You approved a call of the tool as it was then.
    if (record.tool_hash && record.tool_hash !== proxied.hash)
      return refuse("the tool's definition changed while the action waited");
    // The rules now: the API's effective ones (read fresh; the last copy if that fails; none, no
    // run), plus this gateway's own deny policies and protected paths (a path may have become a
    // symlink to .env meanwhile). Delays come only from the effective rules. Limits are the API's.
    // Promise.resolve: an API that throws instead of rejecting still falls back.
    const rules = await Promise.resolve()
      .then(() => api.effectivePolicies())
      .then(
        (fresh) => (effective = fresh),
        () => effective,
      );
    if (!rules) return forged("the confirmed rules could not be read");
    const proposed = {
      ...counted(proxied, claimed.params, rules),
      params: claimed.params,
      provenance: record.provenance,
      ...(record.provenance_detail
        ? { provenance_detail: record.provenance_detail }
        : {}),
    };
    // Rules 1b and 1c that did not finish (out of time, busy) say nothing about the action:
    // never run it on them, never call it forged. Try again later; the API's lease ends it if
    // they never finish.
    const checks = await recheckChecks(proposed, protectedPaths);
    if (checks.unfinished)
      return recheckLater(claimed, claimedAt, attempt, checks.unfinished);
    if (!connected.has(claimed.server))
      return recheckLater(
        claimed,
        claimedAt,
        attempt,
        "the tool server is not connected",
      );
    // Now, and not when we claimed it: others can have run before it for minutes.
    const stopped = await api.killSwitch().catch(() => undefined);
    if (stopped === undefined)
      return recheckLater(
        claimed,
        claimedAt,
        attempt,
        "the kill switch could not be read",
      );
    apiKillSwitch = stopped;
    if (killSwitch || stopped) return refuse("kill switch is on");
    // The API can have taken long for the last answers.
    if (late()) return refuse("it waited too long for its turn");
    const local = await decide(proposed, {
      kill_switch: killSwitch,
      protected_paths: protectedPaths,
      policies: [...rules.policies, ...policies.filter(isStrict)],
      limits: [],
      checks,
      ...(record.trust_keys?.some((key) => rules.trusted.includes(key))
        ? { trusted: CONFIRMED_TRUST }
        : {}),
    });
    if (local.decision === "DENY")
      return forged(`this gateway's rules deny it now: ${local.reason}`);
    if (local.decision === "ASK" && local.rule_id === "fail_closed")
      return forged(`re-check could not finish: ${local.reason}`);
    if (record.status === "staged") {
      if (claimed.via !== "undo_window")
        return forged("a staged action handed out as approved");
      if (local.decision !== "DELAY")
        return forged(
          "nothing that you confirmed lets it run without approval",
        );
      const undoMs =
        (proposed.manifest.undo_window_sec ?? DEFAULT_UNDO_WINDOW_SEC) * 1000;
      if (Date.now() < record.proposed_at + undoMs - CLOCK_SKEW_MS)
        return forged("its undo window has not ended");
      const { unclear } = registry?.state(claimed.server) ?? {};
      if (unclear) return refuse(unclear);
    } else if (claimed.via !== "approval") {
      return forged("it was never approved");
    }

    executed.add(key);
    if (executed.size > EXECUTED_MEMORY)
      executed.delete(executed.values().next().value ?? "");
    await proposals.delete(claimed.id);
    const run = await runUpstream(proxied, claimed.params, key);
    log({
      event: "action",
      id: claimed.id,
      server: claimed.server,
      tool: claimed.tool,
      action: proxied.manifest.action,
      status: run.status,
      ...(run.logged ? { error: run.logged } : {}),
      duration_ms: run.duration_ms,
    });
    await report(claimed.id, {
      gateway_id: gatewayId,
      status: run.status,
      ...(run.error ? { error: run.error } : {}),
      ...undoFor(proxied, claimed.params, run),
    });
  };

  /**
   * The user pressed Revert for an action that this gateway ran. It proposes the reverse call like
   * any other, and never runs it now: the API lets it wait for the user's approval.
   */
  const proposeRevert = async (asked: AskedRevert) => {
    const skip = (reason: string) =>
      log({
        event: "revert_not_proposed",
        level: "error",
        id: asked.id,
        server: asked.server,
        tool: asked.tool,
        reason,
      });
    const proxied = tools.get(`${asked.server}${TOOL_SEPARATOR}${asked.tool}`);
    if (!proxied) return skip("tool not available on this gateway");
    const { params } = asked;
    const { warning } = registry?.state(proxied.server) ?? {};
    const proposal: ProposeRequest = {
      id: ulid(),
      gateway_id: gatewayId,
      agent: asked.agent,
      server: proxied.server,
      tool: proxied.tool.name,
      manifest: claimed(proxied, params),
      manifest_source: proxied.source,
      params,
      tool_hash: proxied.hash,
      // The API knows who pressed Revert.
      provenance: "unknown",
      kill_switch: killSwitch,
      ...(my_domains.length > 0 ? { my_domains: [...my_domains] } : {}),
      ...(warning ? { registry_warning: warning } : {}),
      protected_paths: protectedPaths,
      reverts: asked.id,
    };
    const proposedAt = Date.now();
    const done = settling(proposal.id);
    try {
      const res = await api.propose(proposal);
      apiKillSwitch = res.kill_switch;
      log({
        event: "action",
        id: res.id,
        agent: asked.agent,
        server: asked.server,
        tool: asked.tool,
        reverts: asked.id,
        status: res.status,
        decision: res.decision,
        rule_id: res.rule_id,
      });
      // An identical call waits already, with its own record.
      if (res.duplicate || res.decision === "DENY") return;
      if (res.status !== "pending_approval") {
        // Fail closed: a revert only ever runs after an approval.
        if (res.status === "executing")
          await report(res.id, {
            gateway_id: gatewayId,
            status: "failed",
            error: "a revert must wait for your approval",
          });
        else await api.withdraw(res.id, "not_recorded");
        return skip(`unexpected status ${res.status}`);
      }
      // As for every call: this gateway's own rules can deny what the API lets wait for you.
      const local = await decide(
        {
          manifest: proposal.manifest,
          manifest_source: proxied.source,
          params,
          provenance: "unknown",
        },
        {
          kill_switch: killSwitch,
          protected_paths: protectedPaths,
          policies: ownRules(policies),
          limits: [],
        },
      );
      if (local.decision === "DENY") {
        await api.withdraw(res.id, "local_deny");
        return skip(`this gateway's own rules deny it (${local.rule_id})`);
      }
      if (
        !(await recordHeld(
          res,
          res.status,
          proxied,
          params,
          "unknown",
          undefined,
          proposedAt,
          asked.agent,
        ))
      )
        skip("could not record it locally");
    } catch (err) {
      skip(errorMessage(err));
      if (!(err instanceof ApiRejectedError)) {
        await buffer.add({ kind: "withdraw", id: proposal.id });
        markDown(err);
      }
    } finally {
      done();
    }
  };

  /** Until the returned function is called, a claim of this action waits for its record. */
  const settling = (id: string) => {
    let done = () => {};
    inflight.set(
      id,
      new Promise<void>((resolve) => {
        done = resolve;
      }),
    );
    return () => {
      inflight.delete(id);
      done();
    };
  };

  /**
   * Remembers a held action: when it comes due, only what this gateway recorded may run. If it
   * cannot, it withdraws the action and returns false.
   */
  const recordHeld = async (
    res: ProposeResponse,
    status: "staged" | "pending_approval",
    proxied: ProxiedTool,
    params: Record<string, unknown>,
    provenance: ProposeRequest["provenance"],
    detail: string | undefined,
    proposedAt: number,
    agent: string,
  ): Promise<boolean> => {
    const { name: tool } = proxied.tool;
    const trust_keys = trustKeys(
      secret,
      {
        ...{ agent, server: proxied.server, tool },
        ...{ tool_hash: proxied.hash, params },
      },
      my_domains,
    );
    const until = Math.max(
      Date.parse(res.execute_at ?? "") || 0,
      Date.parse(res.expires_at ?? "") || 0,
      Date.now() + MAX_HOLD_MS,
    );
    const recorded = await proposals
      .put({
        id: res.id,
        server: proxied.server,
        tool,
        params_hmac: hashParams(params, proposalsKey),
        tool_hash: proxied.hash,
        trust_keys,
        provenance,
        ...(detail ? { provenance_detail: detail.slice(0, 1000) } : {}),
        status,
        proposed_at: proposedAt,
        keep_until: until + RECORD_MARGIN_MS,
      })
      .catch(() => false);
    if (recorded) return true;
    log({ event: "proposal_not_recorded", level: "error", id: res.id });
    void api.withdraw(res.id, "not_recorded").catch(() => undefined);
    return false;
  };

  let toolsAsked = Date.now();
  const claimLoop = async () => {
    const stop = new AbortController();
    stopClaiming = stop;
    // Also stops on its own signal: a kill switch turned on and off again while a claim was out
    // left this loop running with an aborted signal, which the API answers at once (a busy loop).
    while (
      online &&
      !killSwitch &&
      connected.size > 0 &&
      !closing.signal.aborted &&
      !stop.signal.aborted
    ) {
      let res;
      try {
        res = await api.claim(
          {
            gateway_id: gatewayId,
            servers: [...connected.keys()],
            wait_ms: claimWaitMs,
          },
          AbortSignal.any([closing.signal, stop.signal]),
        );
      } catch (err) {
        if (closing.signal.aborted || stop.signal.aborted) return;
        markDown(err);
        return;
      }
      apiKillSwitch = res.kill_switch;
      leaseMs = res.lease_ms ?? DEFAULT_LEASE_MS;
      for (const action of res.actions) inOrder(action, Date.now());
      for (const asked of res.reverts ?? []) void track(proposeRevert(asked));
      // Did the user confirm something? At most once in a poll's time.
      if (Date.now() - toolsAsked >= claimWaitMs) {
        toolsAsked = Date.now();
        const waiting = [...lists.keys()].filter((s) =>
          toolsOf(s).some((t) => t.held),
        );
        // The rules too: what you changed since counts if the API stops.
        const rules = async () => {
          effective = await api.effectivePolicies();
        };
        await Promise.all([rules(), ...waiting.map(syncTools)]).catch(
          (err: unknown) =>
            log({ event: "api_sync_failed", error: errorMessage(err) }),
        );
      }
      // The API answers at once while its own kill switch is on: poll gently instead.
      if (res.kill_switch)
        await sleep(Math.min(claimWaitMs, 5000), undefined, {
          signal: closing.signal,
        }).catch(() => undefined);
    }
  };

  const startClaiming = () => {
    if (claiming || !online || killSwitch || closing.signal.aborted) return;
    if (connected.size === 0) return;
    claiming = true;
    void claimLoop().finally(() => {
      claiming = false;
      // Stopped by a kill switch that is off again by now: claim again, with a fresh signal.
      startClaiming();
    });
  };

  // --- the MCP server -------------------------------------------------------------------------

  const server = new Server(
    { name: "consent-layer", version: VERSION },
    { capabilities: { tools: { listChanged: true } } },
  );

  // outputSchema is dropped: a held or denied result carries no structuredContent, which clients
  // would reject for a tool that declares one. Upstream structuredContent still passes through.
  const exposedTools = (): Tool[] =>
    [...tools].flatMap(([name, { server, tool, held }]) => {
      // No word of the server that you have not reviewed, so not the name of a new tool either.
      if (held)
        return Object.hasOwn(pins.get(server) ?? {}, tool.name)
          ? heldDefinition(name)
          : [];
      const exposed: Tool = { ...tool, name };
      delete exposed.outputSchema;
      return exposed;
    });
  server.setRequestHandler("tools/list", () => ({
    tools: [...exposedTools(), ACTION_STATUS_TOOL],
  }));

  /** It asks the API for one word. Nothing is proposed or recorded, so it is no action itself. */
  const actionStatus = async (
    agent: string,
    args: unknown,
  ): Promise<CallToolResult> => {
    const asked = ActionStatusArgs.safeParse(args);
    if (!asked.success)
      return textResult(
        "No status: give `id`, the 26 characters of an action id, and nothing else.",
        true,
      );
    const { id } = asked.data;
    try {
      const status = await api.actionStatus(id, gatewayId);
      log({ event: "status_asked", agent, id, status });
      return textResult(`Action ${id}: ${status}`);
    } catch (err) {
      log({ event: "status_asked", agent, id, error: errorMessage(err) });
      return textResult(
        err instanceof ApiRejectedError &&
          err.status === 404 &&
          err.message.endsWith(NO_SUCH_ACTION)
          ? `No status: this gateway has no action ${id}. Actions of the Claude Code hook or of an SDK are not here.`
          : "No status: Consent Layer cannot tell now. The action can still wait, run or be done.",
        true,
      );
    }
  };

  /** Tells the client that its list of tools is old, if it is. */
  let announced = JSON.stringify(exposedTools());
  function announce() {
    const now = JSON.stringify(exposedTools());
    if (now === announced) return;
    announced = now;
    // Not connected yet: the client reads the list later anyway.
    server.sendToolListChanged().catch(() => undefined);
  }

  const reading = new Map<string, "once" | "again">();
  /** When each server's list was read again, in the last ten minutes. */
  const reads = new Map<string, number[]>();
  /**
   * A server says that its tools changed. One read at a time, and one more if it says so again,
   * each time after a longer wait: a server must not keep the gateway and the audit log busy.
   */
  onListChanged = (name, client) => {
    if (closing.signal.aborted) return;
    if (reading.has(name)) {
      reading.set(name, "again");
      return;
    }
    reading.set(name, "once");
    void (async () => {
      const recent = (reads.get(name) ?? []).filter(
        (at) => Date.now() - at < 600_000,
      );
      reads.set(name, [...recent, Date.now()]);
      if (recent.length > 0)
        await sleep(Math.min(60_000, 250 * 2 ** recent.length), undefined, {
          signal: closing.signal,
        }).catch(() => undefined);
      if (closing.signal.aborted) return;
      reading.set(name, "once");
      try {
        await loadTools(name, client);
        // Until the registry's own turn (watch), which also stops the server.
        refuseRevoked(name);
        log({
          event: "tools_changed",
          server: name,
          tools: toolsOf(name).length,
        });
        announce();
        if (online) await syncTools(name);
      } catch (err) {
        // The old list stays.
        if (err instanceof ApiUnreachableError) markDown(err);
        else
          log({
            event: "upstream_error",
            level: "error",
            server: name,
            error: serverError(err),
          });
      }
      const again = reading.get(name) === "again";
      reading.delete(name);
      if (again) onListChanged(name, client);
    })();
  };
  onConnected = (name) => {
    announce();
    if (!online) return; // synced when the API is back (syncWithApi)
    syncTools(name).then(startClaiming, markDown);
  };
  for (const [name, client] of early)
    if (connected.get(name) === client) onListChanged(name, client);
  registry?.watch(() => {
    for (const { name } of upstreams)
      try {
        refuseRevoked(name);
      } catch {
        void connected.get(name)?.close();
      }
    announce();
  });

  const callTool = async (
    request: CallToolRequest,
    ctx: ServerContext,
  ): Promise<CallToolResult> => {
    const { name, arguments: args } = request.params;
    const agent = agentName(ctx.mcpReq.envelope, server.getClientVersion());
    if (closing.signal.aborted) return textResult(STOPPING, true);
    if (name === ACTION_STATUS_TOOL.name) return actionStatus(agent, args);
    const proxied = tools.get(name);
    if (!proxied) {
      // Not an action (nothing can run), but worth seeing: agents probing for tools.
      log({
        event: "rejected_unknown_tool",
        ts: new Date().toISOString(),
        agent,
        tool: name.slice(0, 200),
        params: redactParams(args, undefined, { denied: true }),
      });
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Unknown tool: ${name.slice(0, 200)}`,
      );
    }

    // Before any decision: nobody should have to approve a call that cannot run now.
    const pause = circuits.wait(name);
    if (pause > 0) {
      log({
        event: "circuit_refused",
        agent,
        server: proxied.server,
        tool: proxied.tool.name,
      });
      return textResult(
        `Not run: this tool did not answer several times in a row. Try again in ${Math.ceil(pause / 1000)} seconds.`,
        true,
      );
    }

    // Not of a tool that waits for a review: the answer would name its parameters.
    const misfit = proxied.held
      ? undefined
      : paramsProblem(proxied.tool.inputSchema, args ?? {});
    const problem = !hasOneForm(args)
      ? "a parameter has half of a character, or is nested too deeply"
      : misfit && `this call does not fit the tool's input schema. ${misfit}`;
    if (problem) {
      log({
        event: "rejected_params",
        agent,
        server: proxied.server,
        tool: proxied.tool.name,
      });
      return textResult(`Not run: ${problem}.`, true);
    }

    // Provenance: is this call influenced by content an earlier tool call returned?
    const session = ctx.sessionId ?? "default";
    const meta = ctx.mcpReq._meta;
    const rawTurn = meta?.[USER_TURN_META_KEY];
    const turn =
      typeof rawTurn === "string" ? rawTurn.slice(0, 200) : undefined;
    const origin = tracker.check(session, args ?? {}, turn);
    const params = args ?? {};
    const { source } = proxied;
    const manifest = claimed(proxied, params);
    const listed = registry?.state(proxied.server);

    const base = (id: string) => ({
      id,
      agent,
      server: proxied.server,
      tool: proxied.tool.name,
      action: manifest.action,
      provenance: origin.provenance,
      created_at: new Date().toISOString(),
    });
    const logDecision = (
      id: string,
      decision: Pick<Decision, "decision" | "rule_id" | "reason">,
      extra: Record<string, unknown> = {},
    ) => {
      const summary = base(id);
      log({
        event: "action",
        ...summary,
        status: "proposed",
        ...(origin.detail ? { provenance_detail: origin.detail } : {}),
        decision: decision.decision,
        rule_id: decision.rule_id,
        reason: decision.reason,
        params: redactParams(params, manifest, {
          key: contentKey,
          denied: decision.decision === "DENY",
        }),
        ...extra,
      });
      return (status: ActionStatus, more: Record<string, unknown> = {}) =>
        log({
          event: "action",
          ...summary,
          status,
          decision: decision.decision,
          ...extra,
          ...more,
        });
    };

    /** Runs an allowed call now and hands its result back to the agent. */
    const runNow = async (
      id: string,
      outcome: ReturnType<typeof logDecision>,
      after: (run: UpstreamRun) => Promise<void>,
    ) => {
      const progressToken = meta?.progressToken;
      const run = await runUpstream(proxied, params, id, {
        signal: ctx.mcpReq.signal,
        // Numbers only: the server's message is text that the agent would read as progress, not as
        // a result, so nothing would count it as untrusted.
        ...(progressToken === undefined
          ? {}
          : {
              onprogress: ({ progress, total }) =>
                void ctx.mcpReq
                  .notify({
                    method: "notifications/progress",
                    params: {
                      progressToken,
                      progress,
                      ...(total === undefined ? {} : { total }),
                    },
                  })
                  .catch(() => undefined),
            }),
      });
      // Whatever the tool returned (an email, a page, an error message) is untrusted from now on.
      tracker.record(
        session,
        manifest.action,
        run.result ?? {
          content: [
            {
              type: "text",
              text: run.err instanceof Error ? run.err.message : run.error,
            },
          ],
        },
        turn,
      );
      outcome(run.status, {
        duration_ms: run.duration_ms,
        ...(run.logged ? { error: run.logged } : {}),
      });
      await after(run);
      if (run.result) return run.result;
      if (run.lost) return textResult(run.lost, true);
      throw run.err;
    };

    const onDecision = async (
      res: ProposeResponse,
    ): Promise<CallToolResult> => {
      if (res.duplicate) {
        // Agreed default: a retried identical call gets the held action, not a second one.
        log({
          event: "duplicate_pending",
          id: res.id,
          agent,
          tool: proxied.tool.name,
        });
        return heldResult(res.status, res.id, res.reason, res.execute_at);
      }
      const outcome = logDecision(res.id, res);
      if (res.decision === "DENY") {
        outcome("denied");
        return blocked(res.reason);
      }
      if (res.decision === "ASK" || res.decision === "DELAY") {
        if (res.status !== "staged" && res.status !== "pending_approval") {
          outcome("failed", { error: `unexpected status ${res.status}` });
          return textResult(
            "Not run: Consent Layer returned an inconsistent answer.",
            true,
          );
        }
        const recorded = await recordHeld(
          res,
          res.status,
          proxied,
          params,
          origin.provenance,
          origin.detail,
          proposedAt,
          agent,
        );
        if (!recorded) {
          outcome("failed", { error: "could not record it locally" });
          return textResult(
            "Not run: Consent Layer could not record this action locally, so it was withdrawn.",
            true,
          );
        }
        outcome(res.status);
        return heldResult(res.status, res.id, res.reason, res.execute_at);
      }
      if (res.status !== "executing") {
        // An ALLOW the API did not record as running: do not run it.
        outcome("failed", { error: `unexpected status ${res.status}` });
        return textResult(
          "Not run: Consent Layer returned an inconsistent answer.",
          true,
        );
      }
      return runNow(res.id, outcome, (run) => {
        void track(
          report(res.id, {
            gateway_id: gatewayId,
            status: run.status,
            ...(run.error ? { error: run.error } : {}),
            ...undoFor(proxied, params, run),
          }),
        );
        return Promise.resolve();
      });
    };

    /**
     * Defence in depth: this gateway's own deny policies, protected paths and file kill switch
     * apply to every call, whatever the API answered. The API decides with its effective rules,
     * which an approver can change (a rejected revision drops its denies); the file can't be.
     */
    const localRules = async (): Promise<Decision> => {
      const local = await decide(
        {
          manifest,
          manifest_source: source,
          params,
          provenance: origin.provenance,
          ...(origin.detail ? { provenance_detail: origin.detail } : {}),
        },
        {
          kill_switch: killSwitch,
          protected_paths: protectedPaths,
          policies: ownRules(policies),
          limits: [],
        },
      );
      if (!listed?.unclear || local.decision === "DENY") return local;
      const reason = holdsForReview(local) ? ` ${local.reason}` : "";
      return {
        decision: "ASK",
        rule_id: "needs_review",
        reason: listed.unclear + reason,
      };
    };
    /**
     * Its rules could not decide (a value a deny policy cannot read, or an error): the proposal
     * asks the API to hold it for the user (`hold_for_review`). An `ask` policy of the file does
     * the same, in case the API does not have it yet. A risk-tier ASK is the API's own.
     */
    const holdsForReview = (d: Decision) =>
      d.decision === "ASK" &&
      (d.rule_id === "needs_review" ||
        d.rule_id === "fail_closed" ||
        d.rule_id.startsWith("policy:"));
    /**
     * What this gateway refuses whatever the API answered: anything its rules deny, and (fail
     * closed) a call they hold for review that the API let run anyway.
     */
    const localRefusal = async (res: ProposeResponse) => {
      const local = await localRules();
      if (local.decision === "DENY") return local;
      if (
        holdsForReview(local) &&
        (res.status === "executing" || res.status === "staged")
      )
        return local;
      return undefined;
    };

    /** The API let it through (or held it) but this gateway's rules deny it: it never runs. */
    const refuseLocally = (
      res: ProposeResponse,
      local: Pick<Decision, "decision" | "rule_id" | "reason">,
    ): CallToolResult => {
      const outcome = logDecision(res.id, local, {
        api_decision: res.decision,
      });
      if (res.status === "executing")
        void report(res.id, {
          gateway_id: gatewayId,
          status: "failed",
          error: `refused by this gateway's own rules (${local.rule_id})`.slice(
            0,
            300,
          ),
        });
      // Held: withdrawn now. If that fails, the re-check before running refuses it anyway.
      else if (res.status === "pending_approval" || res.status === "staged")
        void api.withdraw(res.id, "local_deny").catch(() => undefined);
      outcome("denied");
      return blocked(local.reason);
    };

    /** API unreachable: the file kill switch and deny rules still apply, and only reads run. */
    const decideOffline = async (): Promise<CallToolResult> => {
      const id = ulid();
      const counts = counted(proxied, params, effective);
      const { manifest } = counts;
      const local = await decide(
        {
          ...counts,
          params,
          provenance: origin.provenance,
          ...(origin.detail ? { provenance_detail: origin.detail } : {}),
        },
        {
          kill_switch: killSwitch || apiKillSwitch,
          protected_paths: protectedPaths,
          // Offline only reads run, and none that a policy asks about: the file's and the API's.
          policies: [...policies, ...(effective?.policies ?? [])].filter(
            isStrict,
          ),
          limits: [],
        },
      );
      // Limits need the API's history: a call one applies to cannot be checked, so it does not run.
      const limited = [...limits, ...(effective?.limits ?? [])].some((l) =>
        [manifest.action, ...(counts.also_named ?? [])].some((name) =>
          matchesAction(l.action, name),
        ),
      );
      const read =
        local.decision === "ALLOW" && manifest.risk === 0 && !limited;
      const runs = read && !proxied.held && !listed?.unclear;
      const decision =
        local.decision === "DENY" || runs
          ? local
          : {
              decision: "DENY" as const,
              rule_id: "api_unreachable",
              reason: "Consent Layer API unreachable.",
            };
      const outcome = logDecision(id, decision, { offline: true });
      const event = (
        status: OfflineAction["status"],
        error?: string,
      ): OfflineAction => ({
        ...base(id),
        action: manifest.action,
        risk: manifest.risk,
        ...(origin.detail
          ? { provenance_detail: origin.detail.slice(0, 1000) }
          : {}),
        decision: decision.decision,
        rule_id: decision.rule_id,
        reason: decision.reason.slice(0, 2000),
        status,
        params_preview: redactParams(params, manifest, {
          key: contentKey,
          denied: decision.decision === "DENY",
        }),
        finished_at: new Date().toISOString(),
        ...(error ? { error } : {}),
      });
      if (!runs) {
        outcome("denied");
        if (!(await buffer.add({ kind: "action", action: event("denied") })))
          log({
            event: "offline_event_lost",
            level: "error",
            id,
            kind: "action",
          });
        return decision.rule_id === "api_unreachable"
          ? textResult(
              read && proxied.held ? TOOL_NOT_REVIEWED : API_UNREACHABLE,
              true,
            )
          : blocked(decision.reason);
      }
      // Room for its record first (sized for the longest error): no record, no run.
      const worst = {
        kind: "action" as const,
        action: event("failed", "x".repeat(300)),
      };
      const room = buffer.reserve(
        Buffer.byteLength(`${JSON.stringify(worst)}\n`),
      );
      if (!room) {
        log({
          event: "offline_read_refused",
          level: "error",
          id,
          tool: proxied.tool.name,
          message:
            "Offline log full: reads stop until the API is back and the log is sent.",
        });
        outcome("denied", { error: "offline log full" });
        return textResult(OFFLINE_LOG_FULL, true);
      }
      try {
        return await runNow(id, outcome, ({ status, error }) =>
          room.commit({ kind: "action", action: event(status, error) }),
        );
      } finally {
        room.release();
      }
    };

    if (!online) return decideOffline();
    const ownVerdict = await localRules();
    const proposal: ProposeRequest = {
      id: ulid(),
      gateway_id: gatewayId,
      agent,
      server: proxied.server,
      tool: proxied.tool.name,
      manifest,
      manifest_source: source,
      params,
      tool_hash: proxied.hash,
      provenance: origin.provenance,
      ...(origin.detail
        ? { provenance_detail: origin.detail.slice(0, 1000) }
        : {}),
      kill_switch: killSwitch,
      ...(my_domains.length > 0 ? { my_domains: [...my_domains] } : {}),
      ...(listed?.warning ? { registry_warning: listed.warning } : {}),
      protected_paths: protectedPaths,
      ...(holdsForReview(ownVerdict)
        ? { hold_for_review: ownVerdict.reason.slice(0, 1000) }
        : {}),
    };
    let res: ProposeResponse;
    const proposedAt = Date.now();
    const settled = settling(proposal.id);
    try {
      res = await api.propose(proposal);
    } catch (err) {
      settled();
      if (err instanceof ApiRejectedError) {
        log({
          event: "proposal_refused",
          level: "error",
          id: proposal.id,
          error: errorMessage(err),
        });
        return textResult(
          `Not run: the Consent Layer API refused this action (HTTP ${err.status}).`,
          true,
        );
      }
      if (!(err instanceof ApiUnreachableError)) throw err;
      // It may have been recorded before the reply was lost: withdraw it. It can never run here
      // anyway (this gateway has no record of it).
      if (!(await buffer.add({ kind: "withdraw", id: proposal.id })))
        log({
          event: "offline_event_lost",
          level: "error",
          id: proposal.id,
          kind: "withdraw",
        });
      markDown(err);
      return decideOffline();
    }
    apiKillSwitch = res.kill_switch;
    try {
      const local =
        res.decision === "DENY" ? undefined : await localRefusal(res);
      return await (local ? refuseLocally(res, local) : onDecision(res));
    } finally {
      settled();
    }
  };
  server.setRequestHandler("tools/call", (request, ctx) =>
    track(callTool(request, ctx)),
  );

  // The config's rules go to the API and any offline backlog replays before claiming starts.
  try {
    await syncWithApi();
  } catch (err) {
    markDown(err);
  }
  startClaiming();

  return {
    server,
    setPolicies: (set) => {
      policies = set.policies;
      limits = set.limits;
      if (!online) return; // uploaded when the API is back (syncWithApi)
      syncPolicies().catch((err: unknown) => {
        if (err instanceof ApiRejectedError)
          log({
            event: "policies_refused",
            level: "error",
            error: errorMessage(err),
          });
        else markDown(err);
      });
    },
    setKillSwitch: (on) => {
      killSwitch = on;
      if (!on) return startClaiming();
      cancelHeldPending = true;
      // Stop waiting for due actions now, not when the long-poll returns.
      stopClaiming?.abort();
      if (!online) return;
      api.cancelHeld().then(
        (res) => {
          cancelHeldPending = false;
          log({ event: "held_actions_cancelled", ...res });
        },
        (err: unknown) => markDown(err),
      );
    },
    close: async () => {
      closing.abort();
      registry?.close();
      const settled = async (ms: number) => {
        // A call that ends starts its report: wait for that one too.
        for (const end = performance.now() + ms; running.size > 0;) {
          const left = end - performance.now();
          if (left <= 0) return;
          await Promise.race([
            Promise.all(running),
            sleep(left, undefined, { ref: false }),
          ]);
        }
      };
      await settled(drainMs);
      if (running.size > 0)
        log({
          event: "calls_cut_off",
          level: "warn",
          calls: running.size,
          message: "These calls did not end in time. They may have run.",
        });
      // A call that still runs ends now, and is reported as failed.
      await Promise.allSettled([...connected.values()].map((c) => c.close()));
      await settled(2000);
      // The last answers go out in this turn.
      await sleep(0);
      await server.close().catch(() => undefined);
    },
  };
}
