import { tooLargeToReview } from "./describe.js";
import {
  DEFAULT_UNDO_WINDOW_SEC,
  type Manifest,
  type ResolvedManifest,
  runsCommands,
} from "./manifest.js";
import { type ProtectedChecks, protectedChecks } from "./protected-checks.js";
import type { ProtectedPaths } from "./protected-paths.js";
import {
  type Limit,
  type Policy,
  WINDOW_MS,
  evaluatePolicy,
  matchesAction,
  needsReview,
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
  /** ASK: how many different people must approve (an `ask` policy). Without it, one. */
  people?: number;
}

/**
 * The proposing gateway's own rules could not decide (`hold_for_review`): an ALLOW or a DELAY
 * becomes ASK with its reason, so the user looks before it runs. DENY and ASK stand. Never looser.
 */
export function withGatewayHold(
  decision: Decision,
  reason: string | undefined,
  rule_id = "gateway_review",
): Decision {
  if (
    !reason ||
    (decision.decision !== "ALLOW" && decision.decision !== "DELAY")
  )
    return decision;
  return { decision: "ASK", rule_id, reason };
}

export interface ProposedAction {
  manifest: Manifest;
  manifest_source?: ResolvedManifest["source"];
  /** Other names of the action (settleManifest). Deny policies and limits count for each. */
  also_named?: readonly string[];
  /** The tool's name, if the action is not exactly it (settleManifest). Delays must match both. */
  exact_name?: string;
  params: Record<string, unknown>;
  provenance: Provenance;
  /**
   * Why the action counts as untrusted, never quoting a value, e.g. 'an email address in "to"
   * (hac…, 12 chars, #1f3a9c) appeared in the result of mail.read_inbox'.
   */
  provenance_detail?: string;
}

/**
 * An action that counts towards windowed limits: one that ran, or that is staged (DELAY) or
 * waiting for approval (ASK), so an agent cannot queue past a limit. The API releases the count
 * when an action is cancelled, denied by the user or expires.
 */
export interface CountedAction {
  id?: string;
  action: string;
  /** The tool's own full name (toolAction), if it can be another one. */
  own_name?: string;
  at: number;
  /** Only the params that sum limits read. */
  params: Record<string, unknown>;
}

export interface DecisionContext {
  kill_switch?: boolean;
  /** Built-in deny, right after the kill switch: `.env*`, config, state, the approver secret. */
  protected_paths?: ProtectedPaths;
  policies?: readonly Policy[];
  limits?: readonly Limit[];
  history?: readonly CountedAction[];
  /** Epoch ms. */
  now?: number;
  /**
   * Rules 1b and 1c already worked out for exactly this action and `protected_paths` (by
   * protectedChecks()), e.g. before taking a lock. Absent: decide() runs them itself.
   */
  checks?: ProtectedChecks;
  /**
   * You confirmed that this kind of call needs no question (core trustKey), and why, such as "you
   * approved this 7 times". It turns only the ASK of risk 2 into DELAY.
   */
  trusted?: { rule: "trust" | "trust_model"; reason: string };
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
 * Rules 1b and 1c for an action, in a worker under CHECK_BUDGET_MS (fail closed past it). Pass
 * the result to decide() as `checks` to run them outside a lock or transaction.
 */
export const checksFor = (
  {
    manifest,
    params,
    also_named = [],
  }: Pick<ProposedAction, "manifest" | "params" | "also_named">,
  protected_paths?: ProtectedPaths,
): Promise<ProtectedChecks> =>
  protectedChecks({
    action: also_named.find(runsCommands) ?? manifest.action,
    params,
    protected_paths,
    risk: manifest.risk,
  });

/**
 * Decides ALLOW / DELAY / ASK / DENY for one proposed action. Rules, first match wins:
 * 1. kill switch -> DENY. 1b. a path param pointing at a protected path -> DENY.
 * 1c. a command-running call that references the Consent Layer CLIs, keys or protected paths -> DENY
 *     (a bare `consent-layer` mention: ASK, needs_review).
 * 2. deny policy -> DENY. 3. blast-radius limit -> DENY.
 * 4. untrusted provenance and risk >= 2 -> ASK (risk 3, or any unreadable value -> DENY).
 * 4b. delay policy (risk <= 2, nothing unreadable) -> DELAY.
 * 4c. a value a rule could not read, or params too large for the trusted displays to show in
 *     full (REVIEW_LIMITS) -> ASK (needs_review): never ALLOW, never a silent DENY.
 * 4d. an `ask` policy that matches, or that cannot be read: whatever would run or wait only for its
 *     undo window (4b, 5, 5b) is ASK, and the policy says how many people must approve.
 * 5. risk tier: 0/1 ALLOW, 2/3 ASK. 5b. risk 2, not untrusted, and you confirmed this kind of
 *     call (`trusted`): DELAY. 6. any error -> ASK (fail closed). Never rejects.
 * Rules 1b and 1c run in a worker under CHECK_BUDGET_MS: past it, a read still in rule 1b is
 * denied and anything else asked about ("check took too long"). The event loop never waits on them.
 */
export async function decide(
  action: ProposedAction,
  context: DecisionContext = {},
): Promise<Decision> {
  if (context.kill_switch === true) {
    return {
      decision: "DENY",
      rule_id: "kill_switch",
      reason: "The kill switch is on: every agent action is paused.",
    };
  }
  try {
    const checks =
      context.checks ?? (await checksFor(action, context.protected_paths));
    return withAskPolicies(evaluate(action, context, checks), action, context);
  } catch (err) {
    const detail = (err instanceof Error ? err.message : String(err)).slice(
      0,
      200,
    );
    // No policy could say how many people it needs, so the strictest one counts.
    const people = mostPeople(context.policies);
    return {
      decision: "ASK",
      rule_id: "fail_closed",
      reason: `Consent Layer could not check this action safely (${detail}), so it needs your approval.`,
      ...(people > 1 ? { people } : {}),
    };
  }
}

/** The highest number of people that any policy asks for. */
export const mostPeople = (policies: readonly Policy[] = []): number =>
  Math.max(1, ...policies.map((p) => p.people ?? 1));

/** An `ask` policy only makes a decision stricter. One that cannot be read counts as a match. */
function withAskPolicies(
  decided: Decision,
  { manifest, also_named = [], params }: ProposedAction,
  { policies = [] }: DecisionContext,
): Decision {
  if (decided.decision === "DENY") return decided;
  const asking = policies.filter(
    (policy) =>
      policy.effect === "ask" &&
      [manifest.action, ...also_named].some(
        (name) => evaluatePolicy(policy, name, params).result !== "no",
      ),
  );
  const people = mostPeople(asking);
  const policy = asking.find((p) => (p.people ?? 1) === people);
  if (!policy) return decided;
  const count = `${people} people must approve it.`;
  if (decided.decision === "ASK")
    return people > 1
      ? {
          ...decided,
          reason: `${decided.reason} Your policy "${policy.id}" says that ${count}`,
          people,
        }
      : decided;
  const reason =
    policy.reason ?? `Your policy "${policy.id}" asks about every such call.`;
  return {
    decision: "ASK",
    rule_id: `policy:${policy.id}`,
    ...(people > 1 ? { reason: `${reason} ${count}`, people } : { reason }),
  };
}

function evaluate(
  {
    manifest,
    manifest_source = "local",
    also_named = [],
    exact_name,
    params,
    provenance,
    provenance_detail,
  }: ProposedAction,
  {
    policies = [],
    limits = [],
    history = [],
    now = Date.now(),
    trusted,
  }: DecisionContext,
  { path: hit, command }: ProtectedChecks,
): Decision {
  const { action, risk } = manifest;
  const names = [action, ...also_named];
  if (hit) {
    const param = hit.param.slice(0, 64);
    return {
      decision: "DENY",
      rule_id: "protected_path",
      reason: !hit.unchecked
        ? `Blocked: "${param}" points at ${hit.what}, which agents may not read or change.`
        : param
          ? `Blocked: couldn't check every path in "${param}" (${hit.unchecked}), so it does not run.`
          : `Blocked: couldn't check every path (${hit.unchecked}), so it does not run.`,
    };
  }
  if (command.hit) {
    return {
      decision: "DENY",
      rule_id: "protected_command",
      reason: `Blocked: "${command.hit.param.slice(0, 64)}" ${command.hit.what}; agents may not do that through a tool.`,
    };
  }
  const fromContent = provenance_detail
    ? `${READ_FROM}: ${provenance_detail}`
    : READ_FROM;
  // Values a rule could not read ("1.5k", an object without an address, an encoded blob in a
  // command), and a command that mentions consent-layer. They never decide on their own: the call is asked about (never allowed, never
  // silently denied), unless a later rule denies it for its own reason.
  const review: string[] = [...(command.review ?? [])];
  // Params the trusted displays cannot show in full: never approvable (the API refuses), so
  // never allowed or delayed either. It can only be denied.
  const large = tooLargeToReview(params);
  if (large)
    review.push(`too large to review (${large}): you can only deny it`);

  for (const policy of policies) {
    if (policy.effect !== "deny") continue;
    for (const name of names) {
      const { result, notes } = evaluatePolicy(policy, name, params);
      if (result === "yes") {
        return {
          decision: "DENY",
          rule_id: `policy:${policy.id}`,
          reason: policy.reason ?? `Blocked by your policy "${policy.id}".`,
        };
      }
      review.push(...notes);
    }
  }

  for (const limit of limits) {
    if (!names.some((name) => matchesAction(limit.action, name))) continue;
    const check = checkLimit(
      limit,
      params,
      // Each earlier call counts by any of its names too, or a server that names each tool as it
      // likes gets one budget for each name.
      history.filter((h) =>
        [h.action, h.own_name ?? h.action].some(
          (name) => name === action || matchesAction(limit.action, name),
        ),
      ),
      now,
    );
    if (check.exceeded) {
      return {
        decision: "DENY",
        rule_id: `limit:${limit.id}`,
        reason: check.exceeded,
      };
    }
    if (check.review) review.push(check.review);
  }

  if (provenance === "untrusted_content" && risk >= 2) {
    if (review.length > 0) {
      return {
        decision: "DENY",
        rule_id: "provenance",
        reason: withNotes(
          `Blocked: this action ${fromContent}, and part of it could not be checked.`,
          review,
        ),
      };
    }
    return risk === 3
      ? {
          decision: "DENY",
          rule_id: "provenance",
          reason: `Blocked: this high-risk action (risk 3) ${fromContent}.`,
        }
      : {
          decision: "ASK",
          rule_id: "provenance",
          reason: `This action ${fromContent}.`,
        };
  }

  // Agreed rule: a delay policy may replace a prompt for risk <= 2, never for risk 3, and never
  // for a call with values that need review.
  let otherName = "";
  if (risk <= 2) {
    for (const policy of policies) {
      if (policy.effect !== "delay") continue;
      const { result, notes } = evaluatePolicy(policy, action, params);
      if (
        result === "yes" &&
        exact_name !== undefined &&
        !matchesAction(policy.action, exact_name)
      ) {
        otherName = ` Your policy "${policy.id}" does not count for it, because the tool's exact name is another one. An alias can say that they are the same.`;
        continue;
      }
      if (result === "yes" && review.length === 0) {
        const seconds = manifest.undo_window_sec ?? DEFAULT_UNDO_WINDOW_SEC;
        return {
          decision: "DELAY",
          rule_id: `policy:${policy.id}`,
          reason:
            policy.reason ??
            `Your policy "${policy.id}" lets this run after a ${seconds}-second undo window.`,
        };
      }
      review.push(...notes);
    }
  }

  if (review.length > 0) {
    const text = [...new Set(review)].join("; ");
    return {
      decision: "ASK",
      rule_id: "needs_review",
      reason: `${text.charAt(0).toUpperCase()}${text.slice(1)}.`,
    };
  }

  // Untrusted content never gets here with risk 2. It is said again, because this loosens.
  if (trusted && risk === 2 && provenance !== "untrusted_content")
    return {
      decision: "DELAY",
      rule_id: trusted.rule,
      reason: `Runs after an undo window: ${trusted.reason}.`,
    };

  const [decision, reason] = TIERS[risk];
  return {
    decision,
    rule_id: "risk_tier",
    reason: reason + SOURCE_NOTE[manifest_source] + otherName,
  };
}

/** A non-negative amount, or undefined if it is missing or cannot be read. */
function readAmount(
  params: Record<string, unknown>,
  name: string,
): number | undefined {
  const amount = parseAmount(
    Object.hasOwn(params, name) ? params[name] : undefined,
  );
  return Number.isNaN(amount) || amount < 0 ? undefined : amount;
}

function checkLimit(
  limit: Limit,
  params: Record<string, unknown>,
  history: readonly CountedAction[],
  now: number,
): { exceeded?: string; review?: string } {
  if ("items" in limit) {
    const count = limit.items.reduce(
      (total, name) =>
        total +
        valuesOf(Object.hasOwn(params, name) ? params[name] : undefined).length,
      0,
    );
    return count > limit.max
      ? {
          exceeded: `This has ${count} values in ${limit.items.join(", ")}; your limit "${limit.id}" allows ${limit.max} per action.`,
        }
      : {};
  }

  // ponytail: linear scan of in-memory history; fine for one user, Postgres takes over in P1.4.
  const since = now - WINDOW_MS[limit.per];
  const recent = history.filter((h) => h.at > since);

  if ("sum" in limit) {
    // An amount that cannot be read must never pass a spend limit: it needs review instead.
    const current = readAmount(params, limit.sum);
    if (current === undefined) return { review: needsReview(limit.sum) };
    let total = current;
    for (const earlier of recent) {
      const amount = readAmount(earlier.params, limit.sum);
      if (amount === undefined) {
        return {
          review: `couldn't total ${limit.sum} for limit "${limit.id}" (an earlier value is unreadable), needs your review`,
        };
      }
      total += amount;
    }
    return total > limit.max
      ? {
          exceeded: `This would bring "${limit.sum}" to ${total} in the last ${limit.per}; your limit "${limit.id}" is ${limit.max}.`,
        }
      : {};
  }

  return recent.length >= limit.max
    ? {
        exceeded: `${recent.length} matching actions in the last ${limit.per} already ran or are waiting; your limit "${limit.id}" is ${limit.max}.`,
      }
    : {};
}
