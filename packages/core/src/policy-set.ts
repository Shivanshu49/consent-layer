import { createHash } from "node:crypto";
import { z } from "zod";
import { policyMessage } from "./policy-review.js";
import { canonicalJson } from "./canonical-json.js";
import { LimitSchema, type Policy, PolicySchema } from "./policy.js";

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
  createHash("sha256").update(policyMessage(set)).digest("hex");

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

export {
  diffPolicySets,
  type PolicyChange,
  type PolicySetDiff,
} from "./policy-review.js";
