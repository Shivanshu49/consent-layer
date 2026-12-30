/**
 * Asks Consent Layer about one call of a tool that another program runs: Claude Code (claude-code.ts)
 * or a program with one of the SDKs (sdk.ts). Each check is a process of its own.
 */
import {
  CONTENT_KEY,
  DEFAULT_UNDO_WINDOW_SEC,
  EffectivePoliciesSchema,
  OfflineActionSchema,
  ProposeRequestSchema,
  Ulid,
  canonicalJson,
  checksFor,
  consentCommand,
  decide,
  derivedKey,
  isStrict,
  ownRules,
  loadServiceSecret,
  manifestForCall,
  manifestOf,
  matchesAction,
  redactParams,
  settleManifest,
  type OfflineAction,
  type OwnManifests,
  type ProposeRequest,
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
  protectedPathsFor,
  type Config,
} from "./config.js";
import { HookState } from "./hook-state.js";

const Held = z.object({
  key: z.string(),
  via: z.enum(["approval", "undo_window"]),
  earliest: z.number(),
  /** Whether it counted as untrusted when it was asked. A record without it is an older one. */
  untrusted: z.boolean().default(true),
});
const Run = z.object({ id: Ulid, offline: OfflineActionSchema.optional() });

export type Verdict =
  | { decision: "run" }
  | {
      decision: "deny" | "wait";
      reason: string;
      id?: string;
      retry_at?: string;
    };
const deny = (reason: string, id?: string): Verdict => ({
  decision: "deny",
  reason,
  ...(id ? { id } : {}),
});
export const failed = () =>
  deny(
    "Consent Layer could not check this call. Check its configuration and the API.",
  );
const tooMany = () =>
  `Too many calls in one minute. A gateway that the user has not confirmed can make only a few: the user confirms it with ${consentCommand("gateways")} or on the paired phone.`;
/** A call that waits asks again and again. It is still waiting if it asked too often. */
const stillWaiting = (id: string): Verdict => ({
  decision: "wait",
  reason: `Not run. Check action ${id}. ${tooMany()}`,
  id,
  retry_at: new Date(Date.now() + WAIT_MS).toISOString(),
});
const refused = (id: string) =>
  deny(`Consent Layer blocked this call. Check action ${id}.`, id);
export const WAIT_MS = 10_000;
export const DAY = 86_400_000;

export interface ToolCall {
  agent: string;
  server: string;
  tool: string;
  params: Record<string, unknown>;
  /** The folder that relative paths start from. */
  cwd: string;
  /** How the user sees that folder. As a path, it counts as one that the call uses. */
  shown_cwd?: string;
  /** The same for an identical call in the same session: a retry finds its approval by it. */
  key: string;
  /** This one invocation: it runs once. */
  runKey: string;
  /** The id in the "wait" that this invocation got before. */
  waiting_for?: string;
  /** How long it waits for your approval. Default and most: WAIT_MS. */
  wait_ms?: number;
  /** True in the state if a tool returned something since the last prompt. */
  taintKey: string;
  /** What the caller claims. Both only make it stricter. */
  untrusted?: boolean;
  risk?: 1 | 2 | 3;
}

export type Api = Omit<ConsentApi, "health" | "killSwitch" | "actionStatus">;
export interface Guard {
  api: Api;
  state: HookState;
  secret: Buffer;
  env: NodeJS.ProcessEnv;
  config: Config;
  /** Reads the config again. */
  read: () => Promise<Config>;
  /** Undefined if there is none: then the rules are only the API's. */
  file?: string;
}

/** `name`: the folder of its state, and so its own gateway id. Close the state after use. */
export async function openGuard(
  name: "claude-code" | "sdk",
  read: () => Promise<Config>,
  env: NodeJS.ProcessEnv,
  { file, api }: { file?: string; api?: Api },
): Promise<Guard> {
  assertNoApproverSecret(env);
  const { secret } = loadServiceSecret(env);
  const config = await read();
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(config.api_url))
    throw new Error("The API must be on this computer");
  return {
    ...{ env, config, read, secret, file },
    api:
      api ?? httpConsentApi({ url: config.api_url, secret, timeoutMs: 2000 }),
    state: new HookState(config.state_dir, name),
  };
}

async function proposal(
  { file, env, state, config }: Guard,
  call: ToolCall,
  tainted = call.untrusted === true ||
    state.get(call.taintKey, z.boolean()) === true,
  online = true,
): Promise<ProposeRequest> {
  const { agent, server, tool, params, cwd, shown_cwd = cwd } = call;
  // Without a file, yours are the ones that you confirmed. Else a claim from the name alone would
  // count where it is stricter. Offline it does: the rules that we have can be old.
  const own = file
    ? await loadOwnManifests(config)
    : online
      ? state.get("rules", EffectivePoliciesSchema)
      : undefined;
  const resolved = manifestOf({ server, name: tool }, own);
  if (Object.hasOwn(params, "_consent_cwd"))
    throw new Error("Reserved parameter");
  const manifest = manifestForCall(resolved, params);
  return ProposeRequestSchema.parse({
    id: ulid(),
    gateway_id: state.gatewayId,
    hook_key: call.key,
    ...(call.waiting_for ? { waiting_for: call.waiting_for } : {}),
    ...{ agent, server, tool },
    manifest: {
      ...manifest,
      risk: Math.max(manifest.risk, call.risk ?? 0),
    },
    manifest_source: resolved.source,
    params: { ...params, _consent_cwd: shown_cwd },
    provenance: tainted ? "untrusted_content" : "agent",
    ...(tainted
      ? {
          provenance_detail:
            "A tool returned content since the last user prompt.",
        }
      : {}),
    kill_switch: config.kill_switch,
    ...(config.my_domains.length > 0 ? { my_domains: config.my_domains } : {}),
    protected_paths: protectedPathsFor(
      config,
      file ?? config.state_dir,
      env,
      undefined,
      cwd,
    ),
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

/** The call that `check` let run has ended. */
export async function finish(
  { api, state }: Guard,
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
  { config, state, secret }: Guard,
  req: ProposeRequest,
  runKey: string,
): Promise<Verdict> {
  const cached = state.get("rules", EffectivePoliciesSchema);
  const settled = settle(req, cached);
  const { manifest } = settled;
  const verdict = await decide(settled, {
    kill_switch: req.kill_switch || state.get("kill", z.boolean()),
    protected_paths: req.protected_paths,
    policies: [...config.policies, ...(cached?.policies ?? [])].filter(
      isStrict,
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
      key: derivedKey(secret, CONTENT_KEY),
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
  return { decision: "run" };
}

/** Whether this call can run now. Whoever gets "run" must run exactly this call, once. */
export async function check(guard: Guard, call: ToolCall): Promise<Verdict> {
  try {
    return await propose(guard, call);
  } catch (error) {
    if (!(error instanceof ApiRejectedError && error.status === 429))
      return failed();
    return call.waiting_for ? stillWaiting(call.waiting_for) : deny(tooMany());
  }
}

async function propose(guard: Guard, call: ToolCall): Promise<Verdict> {
  const { api, state, config, file } = guard;
  const { runKey } = call;
  if (state.get(runKey, Run)) return failed();
  let online = true;
  try {
    await applySwitch(api, state, config.kill_switch);
    // Without a file there are no rules here, and an empty upload would ask to remove yours.
    if (file)
      await api.uploadRevision({
        gateway_id: state.gatewayId,
        policies: config.policies,
        limits: config.limits,
        ...(await loadOwnManifests(config)),
      });
    state.set("rules", await api.effectivePolicies());
  } catch (error) {
    if (!(error instanceof ApiUnreachableError)) throw error;
    online = false;
  }
  const req = await proposal(guard, call, undefined, online);
  if (!online) return offline(guard, req, runKey);
  await flush(api, state);
  const local = await decide(req, {
    protected_paths: req.protected_paths,
    kill_switch: req.kill_switch,
    policies: ownRules(config.policies),
  });
  if (
    local.decision === "ASK" &&
    (local.rule_id === "needs_review" ||
      local.rule_id === "fail_closed" ||
      local.rule_id.startsWith("policy:"))
  )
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
  // An action that it waits for can have ended meanwhile.
  if (
    res.kill_switch ||
    res.decision === "DENY" ||
    ["denied", "cancelled", "expired", "failed", "done"].includes(res.status)
  )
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
    const result = await claimHeld(guard, call, req, res);
    if (result !== true) return result;
  }
  if (!state.insert(runKey, { id })) return failed();
  return { decision: "run" };
}

async function claimHeld(
  guard: Guard,
  call: ToolCall,
  req: ProposeRequest,
  res: ProposeResponse,
): Promise<true | Verdict> {
  const { api, state, config } = guard;
  const { key } = call;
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
        untrusted: req.provenance === "untrusted_content",
      },
      Date.now() + 8 * DAY,
    );
  }
  const held = state.get(heldKey, Held);
  if (!held || held.key !== key || held.via !== via) return failed();
  const when = delay ? (res.execute_at ?? "the undo window ends") : "approval";
  const blocked: Verdict = {
    decision: "wait",
    reason: `Not run. Check action ${id}. Retry the identical call in this session only after ${when}.`,
    id,
    ...(delay && res.execute_at ? { retry_at: res.execute_at } : {}),
  };
  if (delay && (res.status !== "executing" || Date.now() < held.earliest))
    return blocked;
  const result = await api
    .claim({
      gateway_id: state.gatewayId,
      servers: [req.server],
      wait_ms:
        res.status === "pending_approval" ? (call.wait_ms ?? WAIT_MS) : 0,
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
    const current = await guard.read();
    await applySwitch(api, state, current.kill_switch);
    if (
      current.kill_switch ||
      current.api_url !== config.api_url ||
      current.state_dir !== config.state_dir
    )
      throw new Error("Hook configuration changed");
    const latest = await proposal(
      { ...guard, config: current },
      call,
      // As you were asked. What another tool returned since then is not behind this call.
      held.untrusted,
    );
    if (canonicalJson(latest.manifest) !== canonicalJson(req.manifest))
      throw new Error("Manifest changed");
    const fresh = await api.effectivePolicies();
    const settled = settle(latest, fresh);
    const checks = await checksFor(settled, latest.protected_paths);
    const check = await decide(settled, {
      checks,
      policies: [...fresh.policies, ...current.policies.filter(isStrict)],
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
