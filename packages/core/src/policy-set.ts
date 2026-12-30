import { createHash } from "node:crypto";
import { z } from "zod";
import { policyMessage } from "./policy-review.js";
import { canonicalJson } from "./canonical-json.js";
import { ManifestSchema } from "./manifest.js";
import { LimitSchema, type Policy, PolicySchema } from "./policy.js";

const uniqueIds = <T extends { id: string }>(items: T[]) =>
  new Set(items.map((item) => item.id)).size === items.length;

const ToolName = z.string().min(1).max(400);
/** Your own manifests and aliases. Both are absent for a gateway without `manifests_dir`. */
export const OwnManifestsShape = {
  manifests: z
    .array(ManifestSchema)
    .max(1000)
    .refine(
      (items) => new Set(items.map((m) => m.action)).size === items.length,
      "a manifest's action must be unique",
    )
    .optional(),
  aliases: z
    .record(ToolName, ManifestSchema.shape.action)
    .refine((names) => Object.keys(names).length <= 1000, "too many aliases")
    .optional(),
};

/** A revision's content: the user's deny/delay policies, limits and manifests. */
export const PolicySetSchema = z.strictObject({
  policies: z
    .array(PolicySchema)
    .max(1000)
    .refine(uniqueIds, "policy ids must be unique"),
  limits: z
    .array(LimitSchema)
    .max(1000)
    .refine(uniqueIds, "limit ids must be unique"),
  ...OwnManifestsShape,
});
export type PolicySet = z.infer<typeof PolicySetSchema>;
/** Your own manifests, and the tools that they stand for under another name. */
export type OwnManifests = Pick<PolicySet, "manifests" | "aliases">;

export const EMPTY_POLICY_SET: PolicySet = { policies: [], limits: [] };

/** What the approver confirms: sha256 of the canonical JSON, so a confirmation binds to content. */
export const policySetHash = (set: PolicySet): string =>
  createHash("sha256").update(policyMessage(set)).digest("hex");

const key = (item: unknown) => canonicalJson(item);
const unique = <T>(items: T[]): T[] => [
  ...new Map(items.map((item) => [key(item), item])).values(),
];
/** Deny and ask policies only stop a call or ask about it. */
export const isStrict = (p: Policy) => p.effect !== "delay";
/**
 * The rules of a gateway's own file, for what it holds or refuses by itself. How many people must
 * approve is only the API's to say: it knows the rules in force.
 */
export const ownRules = (policies: readonly Policy[]): Policy[] =>
  policies.filter(isStrict).map((policy) => {
    const own = { ...policy };
    delete own.people;
    return own;
  });
const isDelay = (p: Policy) => p.effect === "delay";

/**
 * The rules in force: the confirmed revision, tightened at once by every pending one (each gateway
 * has at most one). Deny and ask policies and limits from any of them apply (a union is always
 * stricter: two versions of a limit both apply, so the lower wins). A delay policy, which lets an action run
 * without asking, applies only if the confirmed revision has it and every pending one still does.
 * So adding a deny or a limit, lowering a limit or dropping a delay works immediately; removing a
 * deny or a limit, raising a limit or adding a delay waits for the approver. No upload can undo
 * another's tightening. With nothing confirmed yet, pending revisions count as stricter-only.
 *
 * Manifests are only the confirmed ones. What a gateway's own files say beyond them comes with
 * each call. That and the pending ones count where they are stricter (settleManifest).
 */
export function effectivePolicySet(
  confirmed: PolicySet | undefined,
  pending: readonly PolicySet[] = [],
): PolicySet {
  const base = confirmed ?? EMPTY_POLICY_SET;
  if (pending.length === 0) return base;
  const { manifests, aliases } = base;
  const keptBy = pending.map(
    (set) => new Set(set.policies.filter(isDelay).map(key)),
  );
  return {
    policies: unique([
      ...base.policies.filter(isStrict),
      ...pending.flatMap((set) => set.policies.filter(isStrict)),
      ...base.policies.filter(
        (p) => isDelay(p) && keptBy.every((kept) => kept.has(key(p))),
      ),
    ]),
    limits: unique([...base.limits, ...pending.flatMap((set) => set.limits)]),
    ...(manifests ? { manifests } : {}),
    ...(aliases ? { aliases } : {}),
  };
}

export {
  diffPolicySets,
  type PolicyChange,
  type PolicySetDiff,
} from "./policy-review.js";
