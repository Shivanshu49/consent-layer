import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "./canonical-json.js";
import {
  type Limit,
  LimitSchema,
  type Policy,
  PolicySchema,
} from "./policy.js";

const uniqueIds = <T extends { id: string }>(items: T[]) =>
  new Set(items.map((item) => item.id)).size === items.length;

/** A revision's content: the user's deny/delay policies and blast-radius limits. */
export const PolicySetSchema = z.strictObject({
  policies: z
    .array(PolicySchema)
    .max(1000)
    .refine(uniqueIds, "policy ids must be unique"),
  limits: z
    .array(LimitSchema)
    .max(1000)
    .refine(uniqueIds, "limit ids must be unique"),
});
export type PolicySet = z.infer<typeof PolicySetSchema>;

export const EMPTY_POLICY_SET: PolicySet = { policies: [], limits: [] };

/** What the approver confirms: sha256 of the canonical JSON, so a confirmation binds to content. */
export const policySetHash = (set: PolicySet): string =>
  createHash("sha256").update(canonicalJson(set)).digest("hex");

const key = (item: unknown) => canonicalJson(item);
const unique = <T>(items: T[]): T[] => [
  ...new Map(items.map((item) => [key(item), item])).values(),
];
const isDeny = (p: Policy) => p.effect === "deny";
const isDelay = (p: Policy) => p.effect === "delay";

/**
 * The rules in force: the confirmed revision, tightened at once by every pending one (each gateway
 * has at most one). Deny policies and limits from any of them apply (a union is always stricter:
 * two versions of a limit both apply, so the lower wins). A delay policy, which lets an action run
 * without asking, applies only if the confirmed revision has it and every pending one still does.
 * So adding a deny or a limit, lowering a limit or dropping a delay works immediately; removing a
 * deny or a limit, raising a limit or adding a delay waits for the approver. No upload can undo
 * another's tightening. With nothing confirmed yet, pending revisions count as stricter-only.
 */
export function effectivePolicySet(
  confirmed: PolicySet | undefined,
  pending: readonly PolicySet[] = [],
): PolicySet {
  const base = confirmed ?? EMPTY_POLICY_SET;
  if (pending.length === 0) return base;
  const keptBy = pending.map(
    (set) => new Set(set.policies.filter(isDelay).map(key)),
  );
  return {
    policies: unique([
      ...base.policies.filter(isDeny),
      ...pending.flatMap((set) => set.policies.filter(isDeny)),
      ...base.policies.filter(
        (p) => isDelay(p) && keptBy.every((kept) => kept.has(key(p))),
      ),
    ]),
    limits: unique([...base.limits, ...pending.flatMap((set) => set.limits)]),
  };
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
    const keys = new Set(to.map(key));
    return from.filter((item) => !keys.has(key(item)));
  };
  return {
    added_policies: missing(next.policies, active.policies).map((item) => ({
      item,
      applies: isDeny(item) ? "now" : "on_confirm",
    })),
    removed_policies: missing(active.policies, next.policies).map((item) => ({
      item,
      applies: isDelay(item) ? "now" : "on_confirm",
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
