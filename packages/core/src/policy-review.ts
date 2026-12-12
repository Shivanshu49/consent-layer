/** Shared by the phone and terminal. Keep Node and the server schemas out of the browser. */
import { canonicalJson } from "./canonical-json.js";
import { codePoints, safe } from "./describe.js";
import type { PolicySet } from "./policy-set.js";
import type { Policy, Limit } from "./policy.js";

export const policyMessage = ({ policies, limits }: PolicySet) =>
  canonicalJson({ policies, limits });

export function gatewayMessage({
  id,
  confirmed,
  first_seen_at,
  last_seen_at,
}: {
  id: string;
  confirmed: boolean;
  first_seen_at: string;
  last_seen_at: string;
}): string {
  return canonicalJson({ id, confirmed, first_seen_at, last_seen_at });
}

export interface PolicyChange<T> {
  item: T;
  /** "now": stricter, already in force while pending. "on_confirm": looser, waits for you. */
  applies: "now" | "on_confirm";
}

export interface PolicySetDiff {
  added_policies: PolicyChange<Policy>[];
  removed_policies: PolicyChange<Policy>[];
  added_limits: PolicyChange<Limit>[];
  removed_limits: PolicyChange<Limit>[];
}

/** What confirming `next` would change relative to `active`, for review. A changed item is removed + added. */
export function diffPolicySets(
  active: PolicySet,
  next: PolicySet,
): PolicySetDiff {
  const missing = <T>(from: T[], to: T[]) => {
    const keys = new Set(to.map(canonicalJson));
    return from.filter((item) => !keys.has(canonicalJson(item)));
  };
  return {
    added_policies: missing(next.policies, active.policies).map((item) => ({
      item,
      applies: item.effect === "deny" ? "now" : "on_confirm",
    })),
    removed_policies: missing(active.policies, next.policies).map((item) => ({
      item,
      applies: item.effect === "delay" ? "now" : "on_confirm",
    })),
    added_limits: missing(next.limits, active.limits).map((item) => ({
      item,
      applies: "now",
    })),
    removed_limits: missing(active.limits, next.limits).map((item) => ({
      item,
      applies: "on_confirm",
    })),
  };
}

// Make invisible characters visible and distinguish a literal code-point marker from the real character.
const ruleText = (value: string, max: number) =>
  safe(codePoints(value.slice(0, max).replaceAll("<", "<U+003C>")), Infinity);

const applies = (a: "now" | "on_confirm") =>
  a === "now" ? "applies now" : "applies on confirm";

function describePolicy(sign: string, p: Policy, when?: string): string[] {
  return [
    `  ${sign} ${safe(p.effect)} policy "${safe(p.id, 64)}" on ${safe(p.action)}${when ? `  (${when})` : ""}`,
    ...p.when.map(
      (c) =>
        `      when ${ruleText(c.param, 64)} ${safe(c.op, 64)} ${typeof c.value === "number" ? c.value : `"${ruleText(c.value, 256)}"`}`,
    ),
    ...(p.reason ? [`      reason: ${ruleText(p.reason, 200)}`] : []),
  ];
}

function describeLimit(sign: string, l: Limit, when?: string): string {
  const what =
    "items" in l
      ? `at most ${l.max} values across ${l.items.map((name) => ruleText(name, 64)).join(", ")}`
      : "sum" in l
        ? `"${ruleText(l.sum, 64)}" totals at most ${l.max} per ${safe(l.per, 64)}`
        : `at most ${l.max} per ${safe(l.per, 64)}`;
  return `  ${sign} limit "${safe(l.id, 64)}" on ${safe(l.action)}: ${what}${when ? `  (${when})` : ""}`;
}

export function reviewLines(r: PolicySet, diff: PolicySetDiff) {
  const rules = [
    ...r.policies.flatMap((p) => describePolicy("·", p)),
    ...r.limits.map((l) => describeLimit("·", l)),
  ];
  const items = [
    ...diff.added_policies.flatMap((c) =>
      describePolicy("+", c.item, applies(c.applies)),
    ),
    ...diff.removed_policies.flatMap((c) =>
      describePolicy("-", c.item, applies(c.applies)),
    ),
    ...diff.added_limits.map((c) =>
      describeLimit("+", c.item, applies(c.applies)),
    ),
    ...diff.removed_limits.map((c) =>
      describeLimit("-", c.item, applies(c.applies)),
    ),
  ];
  return { rules, changes: items };
}
