import {
  DEFAULT_UNDO_WINDOW_SEC,
  type Manifest,
  type ResolvedManifest,
} from "./manifest.js";
import {
  type Limit,
  type Policy,
  WINDOW_MS,
  evaluatePolicy,
  matchesAction,
  parseAmount,
  valuesOf,
} from "./policy.js";

/** Who asked for the action. `unknown` (no provenance tracking yet) is treated like `agent`. */
export type Provenance = "user" | "agent" | "untrusted_content" | "unknown";
export type DecisionKind = "ALLOW" | "DELAY" | "ASK" | "DENY";

export interface Decision {
  decision: DecisionKind;
  /** Plain English, for the "why am I asked?" UI and the agent. */
  reason: string;
  rule_id: string;
}

export interface ProposedAction {
  manifest: Manifest;
  manifest_source?: ResolvedManifest["source"];
  params: Record<string, unknown>;
  provenance: Provenance;
}

/**
 * An action that counts towards windowed limits: one that ran, or that is staged (DELAY) or
 * waiting for approval (ASK), so an agent cannot queue past a limit.
 * TODO(P1.4): remove the entry when its action is cancelled, denied by the user or expires.
 */
export interface CountedAction {
  id?: string;
  action: string;
  at: number;
  /** Only the params that sum limits read. */
  params: Record<string, unknown>;
}

export interface DecisionContext {
  kill_switch?: boolean;
  policies?: readonly Policy[];
  limits?: readonly Limit[];
  history?: readonly CountedAction[];
  /** Epoch ms. */
  now?: number;
}

const READ_FROM =
  "may have been prompted by content the agent read (an email, web page or file), not by you";

const SOURCE_NOTE: Record<ResolvedManifest["source"], string> = {
  local: "",
  embedded: " Its risk comes from the server's own, unverified manifest.",
  inferred:
    " This tool has no manifest, so its risk was inferred from its name.",
};

const TIERS = {
  0: ["ALLOW", "Read-only action (risk 0)."],
  1: ["ALLOW", "Draft or local-only action (risk 1)."],
  2: ["ASK", "This action writes, sends or posts (risk 2)."],
  3: ["ASK", "This action deletes, pays, shares or changes access (risk 3)."],
} as const;

const withNotes = (reason: string, notes: readonly string[]) =>
  notes.length === 0
    ? reason
    : `${reason} Note: ${[...new Set(notes)].join("; ")}.`;

/**
 * Decides ALLOW / DELAY / ASK / DENY for one proposed action. Rules, first match wins:
 * 1. kill switch -> DENY. 2. deny policy -> DENY. 3. blast-radius limit -> DENY.
 * 4. untrusted provenance and risk >= 2 -> ASK (risk 3 -> DENY). 4b. delay policy (risk <= 2) -> DELAY.
 * 5. risk tier: 0/1 ALLOW, 2/3 ASK. 6. any error -> ASK (fail closed). Never throws.
 */
export function decide(
  action: ProposedAction,
  context: DecisionContext = {},
): Decision {
  if (context.kill_switch === true) {
    return {
      decision: "DENY",
      rule_id: "kill_switch",
      reason: "The kill switch is on: every agent action is paused.",
    };
  }
  try {
    return evaluate(action, context);
  } catch (err) {
    const detail = (err instanceof Error ? err.message : String(err)).slice(
      0,
      200,
    );
    return {
      decision: "ASK",
      rule_id: "fail_closed",
      reason: `Consent Layer could not check this action safely (${detail}), so it needs your approval.`,
    };
  }
}

function evaluate(
  { manifest, manifest_source = "local", params, provenance }: ProposedAction,
  {
    policies = [],
    limits = [],
    history = [],
    now = Date.now(),
  }: DecisionContext,
): Decision {
  const { action, risk } = manifest;

  for (const policy of policies) {
    if (policy.effect !== "deny") continue;
    const { matches, notes } = evaluatePolicy(policy, action, params);
    if (matches) {
      return {
        decision: "DENY",
        rule_id: `policy:${policy.id}`,
        reason: withNotes(
          policy.reason ?? `Blocked by your policy "${policy.id}".`,
          notes,
        ),
      };
    }
  }

  for (const limit of limits) {
    if (!matchesAction(limit.action, action)) continue;
    const exceeded = limitExceeded(limit, params, history, now);
    if (exceeded)
      return {
        decision: "DENY",
        rule_id: `limit:${limit.id}`,
        reason: exceeded,
      };
  }

  if (provenance === "untrusted_content" && risk >= 2) {
    return risk === 3
      ? {
          decision: "DENY",
          rule_id: "provenance",
          reason: `Blocked: this high-risk action (risk 3) ${READ_FROM}.`,
        }
      : {
          decision: "ASK",
          rule_id: "provenance",
          reason: `This action ${READ_FROM}.`,
        };
  }

  // Agreed rule: a delay policy may replace a prompt for risk <= 2, never for risk 3.
  const skipped: string[] = [];
  if (risk <= 2) {
    for (const policy of policies) {
      if (policy.effect !== "delay") continue;
      const { matches, notes } = evaluatePolicy(policy, action, params);
      if (matches) {
        const seconds = manifest.undo_window_sec ?? DEFAULT_UNDO_WINDOW_SEC;
        return {
          decision: "DELAY",
          rule_id: `policy:${policy.id}`,
          reason:
            policy.reason ??
            `Your policy "${policy.id}" lets this run after a ${seconds}-second undo window.`,
        };
      }
      skipped.push(...notes);
    }
  }

  const [decision, reason] = TIERS[risk];
  return {
    decision,
    rule_id: "risk_tier",
    reason: withNotes(reason + SOURCE_NOTE[manifest_source], skipped),
  };
}

/** A non-negative amount, or throw: an unreadable amount must never pass a spend limit. */
function amountOf(params: Record<string, unknown>, name: string): number {
  const value = Object.hasOwn(params, name) ? params[name] : undefined;
  const amount = parseAmount(value);
  if (Number.isNaN(amount) || amount < 0) {
    throw new Error(`couldn't read ${name} '${String(value).slice(0, 40)}'`);
  }
  return amount;
}

function limitExceeded(
  limit: Limit,
  params: Record<string, unknown>,
  history: readonly CountedAction[],
  now: number,
): string | undefined {
  if ("items" in limit) {
    const count = limit.items.reduce(
      (total, name) =>
        total +
        valuesOf(Object.hasOwn(params, name) ? params[name] : undefined).length,
      0,
    );
    return count > limit.max
      ? `This has ${count} values in ${limit.items.join(", ")}; your limit "${limit.id}" allows ${limit.max} per action.`
      : undefined;
  }

  // ponytail: linear scan of in-memory history; fine for one user, Postgres takes over in P1.4.
  const since = now - WINDOW_MS[limit.per];
  const recent = history.filter(
    (h) => h.at > since && matchesAction(limit.action, h.action),
  );

  if ("sum" in limit) {
    const total =
      recent.reduce((sum, h) => sum + amountOf(h.params, limit.sum), 0) +
      amountOf(params, limit.sum);
    return total > limit.max
      ? `This would bring "${limit.sum}" to ${total} in the last ${limit.per}; your limit "${limit.id}" is ${limit.max}.`
      : undefined;
  }

  return recent.length >= limit.max
    ? `${recent.length} matching actions in the last ${limit.per} already ran or are waiting; your limit "${limit.id}" is ${limit.max}.`
    : undefined;
}
