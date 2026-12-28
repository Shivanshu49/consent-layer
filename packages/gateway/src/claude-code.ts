#!/usr/bin/env node
import { createHmac } from "node:crypto";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  DEFAULT_UNDO_WINDOW_SEC,
  EffectivePoliciesSchema,
  OfflineActionSchema,
  ProposeRequestSchema,
  Ulid,
  canonicalJson,
  checksFor,
  consentCommand,
  decide,
  loadServiceSecret,
  matchesAction,
  CONTENT_KEY,
  derivedKey,
  redactParams,
  manifestForCall,
  manifestOf,
  settleManifest,
  trustKey,
  trustSubject,
  type OfflineAction,
  type ProposeRequest,
  type OwnManifests,
  type ProposeResponse,
} from "@consent-layer/core";
import { ulid } from "ulid";
import { z } from "zod";
import {
  ApiRejectedError,
  ApiUnreachableError,
  httpConsentApi,
  type ConsentApi,
} from "./api-client.js";
import {
  assertNoApproverSecret,
  loadOwnManifests,
  loadConfig,
  protectedPathsFor,
  type Config,
} from "./config.js";
import { HookState } from "./hook-state.js";

const Id = z.string().min(1).max(512);
const Common = z.object({ session_id: Id, agent_id: Id.optional() });
const Tool = Common.extend({
  hook_event_name: z.enum([
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PermissionDenied",
  ]),
  cwd: z.string().max(4096).refine(isAbsolute),
  tool_name: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[a-zA-Z0-9_.:-]+$/),
  tool_use_id: Id,
  // A record parser drops __proto__. Never approve a different set of parameters.
  tool_input: z
    .unknown()
    .refine(
      (v) => !v || typeof v !== "object" || !Object.hasOwn(v, "__proto__"),
    )
    .pipe(z.record(z.string(), z.unknown())),
  mcp_server: z.object({ name: Id, source: Id }).optional(),
});
const Event = z.discriminatedUnion("hook_event_name", [
  Common.extend({ hook_event_name: z.literal("UserPromptSubmit") }),
  Tool,
]);
type ToolEvent = z.infer<typeof Tool>;
const Held = z.object({
  key: z.string(),
  via: z.enum(["approval", "undo_window"]),
  earliest: z.number(),
});
const Run = z.object({ id: Ulid, offline: OfflineActionSchema.optional() });
const deny = (reason: string) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});
const failed = () =>
  deny(
    "Consent Layer could not check this call. Check the hook configuration and the API.",
  );
const tooMany = () =>
  deny(
    `Too many calls in one minute. A gateway that the user has not confirmed can make only a few: the user confirms it with ${consentCommand("gateways")} or on the paired phone.`,
  );
const refused = (id: string) =>
  deny(`Consent Layer blocked this call. Check action ${id}.`);
const WAIT_MS = 10_000;
const MAX_INPUT = 5_000_000;
const DAY = 86_400_000;

function viaGateway(event: ToolEvent) {
  // Older clients supply only the name. Never exempt a known project or plugin override.
  const server = event.mcp_server;
  return (
    /^mcp__consent-layer__.+/.test(event.tool_name) &&
    (!server ||
      (server.name === "consent-layer" &&
        ["user", "local", "managed"].includes(server.source)))
  );
}

type Api = Omit<ConsentApi, "health" | "killSwitch">;
interface HookCall {
  event: ToolEvent;
  file: string;
  env: NodeJS.ProcessEnv;
  state: HookState;
  api: Api;
  key: string;
  taintKey: string;
  secret: Buffer;
  contentKey: Buffer;
}

async function proposal(
  { event, file, env, state, key, taintKey }: HookCall,
  config: Config,
  alreadyTainted = false,
): Promise<ProposeRequest> {
  const tainted = alreadyTainted || state.get(taintKey, z.boolean());
  const mcp = /^mcp__(.+?)__(.+)$/.exec(event.tool_name);
  if (event.tool_name.startsWith("mcp__") && !mcp)
    throw new Error("Invalid MCP tool");
  const server = mcp?.[1] ?? "claude";
  const tool = mcp?.[2] ?? event.tool_name;
  const own = await loadOwnManifests(config);
  const resolved = manifestOf({ server, name: tool }, own);
  if (Object.hasOwn(event.tool_input, "_consent_cwd"))
    throw new Error("Reserved parameter");
  return ProposeRequestSchema.parse({
    id: ulid(),
    gateway_id: state.gatewayId,
    hook_key: key,
    agent: "claude-code",
    server,
    tool,
    manifest: manifestForCall(resolved, event.tool_input),
    manifest_source: resolved.source,
    params: { ...event.tool_input, _consent_cwd: event.cwd },
    provenance: tainted ? "untrusted_content" : "agent",
    ...(tainted
      ? {
          provenance_detail:
            "A tool returned content since the last user prompt.",
        }
      : {}),
    kill_switch: config.kill_switch,
    ...(config.my_domains.length > 0 ? { my_domains: config.my_domains } : {}),
    protected_paths: protectedPathsFor(config, file, env, undefined, event.cwd),
  });
}

async function applySwitch(api: Api, state: HookState, on: boolean) {
  // Keep the cancellation pending across short-lived processes if the API was offline.
  if (on) state.set("cancel", true);
  if (!state.get("cancel", z.boolean())) return;
  await api.cancelHeld();
  state.forget("cancel");
}

async function flush(api: Api, state: HookState) {
  const entries = state.pending();
  const actions = entries.flatMap((e) =>
    e.kind === "action" ? [e.action] : [],
  );
  if (actions.length) {
    await api.replay(state.gatewayId, actions);
    for (const action of actions) state.sent(action.id);
  }
  for (const entry of entries) {
    if (entry.kind === "action") continue;
    try {
      if (entry.kind === "result") await api.report(entry.id, entry.report);
      else await api.withdraw(entry.id);
    } catch (error) {
      if (!(
        error instanceof ApiRejectedError && [404, 409].includes(error.status)
      ))
        throw error;
    }
    state.sent(entry.id);
  }
}

async function finish(
  api: Api,
  state: HookState,
  runKey: string,
  success: boolean,
) {
  const run = state.get(runKey, Run);
  if (!run) return;
  const status = success ? "done" : "failed";
  if (run.offline) {
    state.queue(run.id, {
      kind: "action",
      action: { ...run.offline, status, finished_at: new Date().toISOString() },
    });
  } else {
    const report = { gateway_id: state.gatewayId, status } as const;
    try {
      await api.report(run.id, report);
    } catch {
      state.queue(run.id, { kind: "result", id: run.id, report });
    }
  }
  state.forget(runKey);
}

/** What counts for this call, as the API works it out. */
const settle = (req: ProposeRequest, confirmed: OwnManifests = {}) => ({
  ...req,
  ...settleManifest(
    { server: req.server, name: req.tool },
    req.manifest,
    confirmed,
    req.params,
  ),
});

async function offline(
  req: ProposeRequest,
  config: Config,
  state: HookState,
  runKey: string,
  contentKey: Buffer,
) {
  const cached = state.get("rules", EffectivePoliciesSchema);
  const settled = settle(req, cached);
  const { manifest } = settled;
  const verdict = await decide(settled, {
    kill_switch: req.kill_switch || state.get("kill", z.boolean()),
    protected_paths: req.protected_paths,
    policies: [...config.policies, ...(cached?.policies ?? [])].filter(
      (p) => p.effect === "deny",
    ),
  });
  const limited = [...config.limits, ...(cached?.limits ?? [])].some((l) =>
    [manifest.action, ...(settled.also_named ?? [])].some((name) =>
      matchesAction(l.action, name),
    ),
  );
  const allowed =
    verdict.decision === "ALLOW" && manifest.risk === 0 && !limited;
  const now = new Date().toISOString();
  const event: OfflineAction = {
    id: req.id,
    agent: req.agent,
    server: req.server,
    tool: req.tool,
    action: manifest.action,
    risk: manifest.risk,
    provenance: req.provenance,
    created_at: now,
    finished_at: now,
    params_preview: redactParams(req.params, manifest, {
      key: contentKey,
      denied: !allowed,
    }),
    decision: allowed ? "ALLOW" : "DENY",
    rule_id: allowed ? "risk_tier" : "api_unreachable",
    reason: allowed
      ? "Local read while the API was offline."
      : "The call could not run offline.",
    status: allowed ? "failed" : "denied",
  };
  state.queue(
    req.id,
    { kind: "action", action: event },
    allowed ? Date.now() + 600_000 : 0,
  );
  if (!allowed)
    return deny("Consent Layer is offline. Only permitted reads can run.");
  if (!state.insert(runKey, { id: req.id, offline: event })) return failed();
  return {};
}

async function before(call: HookCall, config: Config, runKey: string) {
  const { api, state } = call;
  if (state.get(runKey, Run)) return failed();
  const req = await proposal(call, config);
  try {
    await applySwitch(api, state, config.kill_switch);
    await api.uploadRevision({
      gateway_id: state.gatewayId,
      policies: config.policies,
      limits: config.limits,
      ...(await loadOwnManifests(config)),
    });
    state.set("rules", await api.effectivePolicies());
  } catch (error) {
    if (error instanceof ApiUnreachableError)
      return offline(req, config, state, runKey, call.contentKey);
    throw error;
  }
  await flush(api, state);
  const local = await decide(req, {
    protected_paths: req.protected_paths,
    kill_switch: req.kill_switch,
    policies: config.policies.filter((p) => p.effect === "deny"),
  });
  if (local.rule_id === "needs_review" || local.rule_id === "fail_closed")
    req.hold_for_review = local.reason;
  let res: ProposeResponse;
  try {
    res = await api.propose(req);
  } catch (error) {
    if (error instanceof ApiUnreachableError)
      state.queue(req.id, { kind: "withdraw", id: req.id });
    throw error;
  }
  state.set("kill", res.kill_switch);
  const id = res.id;
  if (res.idempotency_key !== id || (!res.duplicate && id !== req.id))
    return failed();
  if (res.kill_switch || res.decision === "DENY" || res.status === "denied")
    return refused(id);
  if (
    local.decision === "DENY" ||
    (res.decision === "ALLOW" && local.decision !== "ALLOW")
  ) {
    if (res.status === "pending_approval" || res.status === "staged")
      await api.withdraw(id, "local_deny");
    else if (!res.duplicate && res.status === "executing")
      await api.report(id, {
        gateway_id: state.gatewayId,
        status: "failed",
        error: "Local rules refused the call",
      });
    return refused(id);
  }
  if (res.decision === "ALLOW") {
    if (res.duplicate || res.status !== "executing") return failed();
  } else {
    const result = await claimHeld(call, config, req, res);
    if (result !== true) return result;
  }
  if (!state.insert(runKey, { id })) return failed();
  return {};
}

async function claimHeld(
  call: HookCall,
  config: Config,
  req: ProposeRequest,
  res: ProposeResponse,
): Promise<true | ReturnType<typeof deny>> {
  const { api, state, file, env, key } = call;
  const { id } = res;
  const delay = res.decision === "DELAY";
  const heldKey = "held:" + id;
  const via = delay ? "undo_window" : "approval";
  const pending = delay ? "staged" : "pending_approval";
  if (res.status !== pending && !(res.duplicate && res.status === "executing"))
    return failed();
  if (!res.duplicate) {
    state.set(
      heldKey,
      {
        key,
        via,
        earliest: delay
          ? Date.now() +
            (settle(req, state.get("rules", EffectivePoliciesSchema)).manifest
              .undo_window_sec ?? DEFAULT_UNDO_WINDOW_SEC) *
              1000
          : 0,
      },
      Date.now() + 8 * DAY,
    );
  }
  const held = state.get(heldKey, Held);
  if (!held || held.key !== key || held.via !== via) return failed();
  const when = delay ? (res.execute_at ?? "the undo window ends") : "approval";
  const blocked = deny(
    `Not run. Check action ${id}. Retry the identical call in this session only after ${when}.`,
  );
  if (delay && (res.status !== "executing" || Date.now() < held.earliest))
    return blocked;
  const result = await api
    .claim({
      gateway_id: state.gatewayId,
      servers: [req.server],
      wait_ms: res.status === "pending_approval" ? WAIT_MS : 0,
      hook: { id, key },
    })
    .catch(() => null);
  if (!result) return blocked;
  state.set("kill", result.kill_switch);
  const [claim] = result.actions;
  if (result.kill_switch) return refused(id);
  if (!claim) return blocked;
  state.forget(heldKey);
  try {
    if (
      result.actions.length !== 1 ||
      claim.id !== id ||
      claim.idempotency_key !== id ||
      claim.server !== req.server ||
      claim.tool !== req.tool ||
      claim.via !== held.via ||
      canonicalJson(claim.params) !== canonicalJson(req.params)
    )
      throw new Error("Mismatched claim");
    // A symlink, the file kill switch or a confirmed policy may have changed during the wait.
    const current = await loadConfig(file, env, "hook");
    await applySwitch(api, state, current.kill_switch);
    if (
      current.kill_switch ||
      current.api_url !== config.api_url ||
      current.state_dir !== config.state_dir
    )
      throw new Error("Hook configuration changed");
    const latest = await proposal(
      call,
      current,
      req.provenance === "untrusted_content",
    );
    if (canonicalJson(latest.manifest) !== canonicalJson(req.manifest))
      throw new Error("Manifest changed");
    const fresh = await api.effectivePolicies();
    const settled = settle(latest, fresh);
    const checks = await checksFor(settled, latest.protected_paths);
    const kind = trustSubject(latest);
    const check = await decide(settled, {
      checks,
      ...(kind && fresh.trusted.includes(trustKey(call.secret, kind))
        ? { trusted: "you confirmed that such calls need no question" }
        : {}),
      policies: [
        ...fresh.policies,
        ...current.policies.filter((p) => p.effect === "deny"),
      ],
    });
    if (
      checks.unfinished ||
      check.decision === "DENY" ||
      check.rule_id === "fail_closed" ||
      (delay && check.decision !== "DELAY")
    )
      throw new Error("Rules changed");
  } catch {
    await api.report(id, {
      gateway_id: state.gatewayId,
      status: "failed",
      error: "Hook recheck failed",
    });
    return failed();
  }
  return true;
}

/** A successful check leaves Claude Code's own permission rules in force. */
export async function runHook(
  input: unknown,
  file: string,
  { env = process.env, api }: { env?: NodeJS.ProcessEnv; api?: Api } = {},
) {
  let state: HookState | undefined;
  try {
    const event = Event.parse(input);
    if (event.hook_event_name === "PreToolUse" && viaGateway(event)) return {};
    if (!isAbsolute(file)) return failed();
    assertNoApproverSecret(env);
    const { secret } = loadServiceSecret(env);
    const config = await loadConfig(file, env, "hook");
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(config.api_url)) return failed();
    const client =
      api ?? httpConsentApi({ url: config.api_url, secret, timeoutMs: 2000 });
    state = new HookState(config.state_dir);
    const digest = (...parts: unknown[]) =>
      createHmac("sha256", secret)
        .update(
          canonicalJson([
            "consent-layer/claude-code/v1",
            event.session_id,
            ...parts,
          ]),
        )
        .digest("hex");
    const taint = "taint:" + digest("result");
    if (event.hook_event_name === "UserPromptSubmit") {
      state.forget(taint);
      return {};
    }
    const runKey =
      "run:" +
      digest(
        "invocation",
        event.agent_id ?? null,
        event.tool_use_id,
        event.tool_name,
      );
    if (event.hook_event_name !== "PreToolUse") {
      if (event.hook_event_name !== "PermissionDenied")
        state.set(taint, true, Date.now() + 8 * DAY);
      if (!viaGateway(event))
        await finish(
          client,
          state,
          runKey,
          event.hook_event_name === "PostToolUse",
        );
      return {};
    }
    const key = digest(
      "call",
      event.agent_id ?? null,
      event.cwd,
      event.tool_name,
      event.mcp_server ?? null,
      event.tool_input,
    );
    return await before(
      {
        event,
        file,
        env,
        api: client,
        state,
        key,
        taintKey: taint,
        secret,
        contentKey: derivedKey(secret, CONTENT_KEY),
      },
      config,
      runKey,
    );
  } catch (error) {
    return error instanceof ApiRejectedError && error.status === 429
      ? tooMany()
      : failed();
  } finally {
    state?.close();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      // Where the keys were when the hook was installed: Claude Code's own settings cannot say.
      env: { type: "string", multiple: true },
    },
  });
  if (!values.config) return failed();
  for (const pair of values.env ?? []) {
    const [, name, value] = /^([A-Z_]+)=(.*)$/s.exec(pair) ?? [];
    if (!name) return failed();
    process.env[name] = value;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const data = Buffer.from(chunk as Uint8Array);
    size += data.length;
    if (size > MAX_INPUT) return failed();
    chunks.push(data);
  }
  return runHook(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    ),
    values.config,
  );
}

if (
  import.meta.main ??
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
) {
  process.umask(0o077);
  process.stdout.write(JSON.stringify(await main().catch(failed)) + "\n");
}
