import { describe, expect, it } from "vitest";
import { EffectivePoliciesSchema } from "./api.js";
import type { Limit, Policy } from "./policy.js";
import {
  type PolicySet,
  PolicySetSchema,
  diffPolicySets,
  effectivePolicySet,
  policySetHash,
} from "./policy-set.js";

const deny = (id: string, value = "@evil.com"): Policy => ({
  id,
  effect: "deny",
  action: "gmail.send",
  when: [{ param: "to", op: "ends_with", value }],
});
const delay = (id: string): Policy => ({
  id,
  effect: "delay",
  action: "gmail.send",
  when: [],
});
const limit = (id: string, max: number): Limit => ({
  id,
  action: "gmail.send",
  max,
  per: "hour",
});
const set = (policies: Policy[], limits: Limit[] = []): PolicySet => ({
  policies,
  limits,
});
const ids = (s: PolicySet) => ({
  policies: s.policies.map((p) => `${p.effect}:${p.id}`).sort(),
  limits: s.limits.map((l) => `${l.id}:${"per" in l ? l.max : ""}`).sort(),
});

describe("effectivePolicySet: tighten now, loosen on confirm", () => {
  const confirmed = set([deny("no-evil"), delay("undo")], [limit("sends", 10)]);

  it("is the confirmed revision when nothing is pending", () => {
    expect(effectivePolicySet(confirmed, [])).toEqual(confirmed);
    expect(effectivePolicySet(undefined, [])).toEqual(set([]));
  });

  it("applies an added deny and an added or lowered limit at once", () => {
    const pending = set(
      [deny("no-evil"), deny("no-rival", "@rival.com"), delay("undo")],
      [limit("sends", 3), limit("pays", 1)],
    );
    expect(ids(effectivePolicySet(confirmed, [pending]))).toEqual({
      policies: ["delay:undo", "deny:no-evil", "deny:no-rival"],
      // Both versions of "sends" apply: the lower one wins.
      limits: ["pays:1", "sends:10", "sends:3"],
    });
  });

  it("keeps a removed deny and the old version of a raised limit until confirmed", () => {
    const pending = set([delay("undo")], [limit("sends", 100)]);
    expect(ids(effectivePolicySet(confirmed, [pending]))).toEqual({
      policies: ["delay:undo", "deny:no-evil"],
      limits: ["sends:10", "sends:100"],
    });
  });

  it("drops a removed delay at once, and waits to add a new one", () => {
    expect(
      ids(effectivePolicySet(confirmed, [set([deny("no-evil")])])).policies,
    ).toEqual(["deny:no-evil"]);
    expect(
      ids(effectivePolicySet(set([]), [set([delay("new-undo")])])).policies,
    ).toEqual([]);
    // A delay changed in any way is a new delay: it waits too.
    const changed = { ...delay("undo"), action: "*" };
    expect(
      ids(effectivePolicySet(confirmed, [set([deny("no-evil"), changed])]))
        .policies,
    ).toEqual(["deny:no-evil"]);
  });

  it("treats the first upload, with nothing confirmed, as stricter-only", () => {
    const first = set([deny("no-evil"), delay("undo")], [limit("sends", 5)]);
    expect(ids(effectivePolicySet(undefined, [first]))).toEqual({
      policies: ["deny:no-evil"],
      limits: ["sends:5"],
    });
  });
});

describe("effectivePolicySet: several pending revisions (one per gateway)", () => {
  const confirmed = set([delay("undo")], [limit("sends", 10)]);

  it("applies every pending revision's tightening: one upload cannot undo another's", () => {
    const mine = set([delay("undo"), deny("no-evil")], [limit("sends", 2)]);
    // Another gateway (or a forger) uploads the confirmed content again.
    const theirs = set([delay("undo")], [limit("sends", 10)]);
    expect(ids(effectivePolicySet(confirmed, [mine, theirs]))).toEqual({
      policies: ["delay:undo", "deny:no-evil"],
      limits: ["sends:10", "sends:2"],
    });
  });

  it("keeps a delay only if every pending revision still has it", () => {
    const keeps = set([delay("undo")]);
    const drops = set([]);
    expect(ids(effectivePolicySet(confirmed, [keeps, drops])).policies).toEqual(
      [],
    );
    expect(ids(effectivePolicySet(confirmed, [keeps, keeps])).policies).toEqual(
      ["delay:undo"],
    );
  });
});

describe("diffPolicySets", () => {
  it("says what applies now and what waits for confirmation", () => {
    const active = set([deny("a"), delay("d")], [limit("l", 5)]);
    const next = set([deny("b"), delay("e")], [limit("l", 50)]);
    const diff = diffPolicySets(active, next);
    expect(diff.added_policies.map((c) => [c.item.id, c.applies])).toEqual([
      ["b", "now"],
      ["e", "on_confirm"],
    ]);
    expect(diff.removed_policies.map((c) => [c.item.id, c.applies])).toEqual([
      ["a", "on_confirm"],
      ["d", "now"],
    ]);
    expect(diff.added_limits.map((c) => c.applies)).toEqual(["now"]);
    expect(diff.removed_limits.map((c) => c.applies)).toEqual(["on_confirm"]);
  });
});

describe("policySetHash and schema", () => {
  it("is stable across key order and changes with content", () => {
    const a = set([deny("a")]);
    const reordered = JSON.parse(
      JSON.stringify({ limits: [], policies: a.policies }),
    ) as PolicySet;
    expect(policySetHash(a)).toBe(policySetHash(reordered));
    expect(policySetHash(a)).not.toBe(policySetHash(set([deny("b")])));
    expect(policySetHash(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects duplicate ids", () => {
    expect(PolicySetSchema.safeParse(set([deny("a"), deny("a")])).success).toBe(
      false,
    );
  });

  it("EffectivePoliciesSchema accepts merged rules that tighten the same id", () => {
    const confirmed = set([deny("no-evil", "@evil.com")], [limit("sends", 10)]);
    const pending = set([deny("no-evil", "@bad.com")], [limit("sends", 3)]);
    const merged = effectivePolicySet(confirmed, [pending]);
    expect(merged.policies).toHaveLength(2);
    expect(merged.limits).toHaveLength(2);
    const parsed = EffectivePoliciesSchema.safeParse({
      ...merged,
      confirmed_revision: "01JDM000000000000000000001",
      pending_revisions: ["01JDM000000000000000000002"],
    });
    expect(parsed.success).toBe(true);
  });
});
