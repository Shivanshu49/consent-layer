import { describe, expect, it } from "vitest";
import { EffectivePoliciesSchema } from "./api.js";
import type { Manifest } from "./manifest.js";
import type { Limit, Policy } from "./policy.js";
import { reviewLines } from "./policy-review.js";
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

  it("applies an added ask policy at once, and keeps a removed one until confirmed", () => {
    const ask = (people?: number): Policy => ({
      id: "two",
      effect: "ask",
      action: "bank.*",
      when: [],
      ...(people ? { people } : {}),
    });
    const asks = (confirmed: Policy[], pending: Policy[]) =>
      effectivePolicySet(set(confirmed), [set(pending)]).policies;
    expect(asks([], [ask(2)])).toEqual([ask(2)]);
    expect(asks([ask(2)], [])).toEqual([ask(2)]);
    // Fewer people: both count, and decide() takes the higher number.
    expect(asks([ask(3)], [ask(2)])).toEqual([ask(3), ask(2)]);
    expect(diffPolicySets(set([ask(3)]), set([ask(2)]))).toMatchObject({
      added_policies: [{ applies: "now" }],
      removed_policies: [{ applies: "on_confirm" }],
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

const manifest = (action: string, risk: Manifest["risk"] = 0): Manifest => ({
  action,
  risk,
  reversible: true,
  external: false,
  affects: ["data"],
  params_preview: ["id", "a<b"],
  description: "Reads a record.",
});

describe("your own manifests", () => {
  const own = {
    ...set([deny("a")]),
    manifests: [manifest("crm.get")],
    aliases: { "crm.fetch": "crm.get" },
  };

  it("count only from the confirmed revision", () => {
    const pending = { ...set([deny("b")]), manifests: [manifest("crm.pay")] };
    expect(effectivePolicySet(own, [pending])).toMatchObject({
      manifests: own.manifests,
      aliases: own.aliases,
    });
    expect(effectivePolicySet(undefined, [own])).toEqual(set([deny("a")]));
  });

  it("are a part of what you confirm, and a set without any keeps its old hash", () => {
    const plain = set([deny("a")]);
    const hash = policySetHash(plain);
    expect(policySetHash({ ...plain, manifests: [], aliases: {} })).toBe(hash);
    const hashes = [
      hash,
      policySetHash(own),
      policySetHash({ ...own, manifests: [manifest("crm.get", 1)] }),
      policySetHash({ ...own, aliases: { "crm.fetch": "crm.put" } }),
    ];
    expect(new Set(hashes).size).toBe(4);
  });

  it("are shown whole, with what they change", () => {
    const next = {
      ...own,
      manifests: [manifest("crm.get", 1)],
      aliases: { "crm.\u202efetch": "crm.get" },
    };
    const { rules, changes } = reviewLines(next, diffPolicySets(own, next));
    expect(rules.join("\n")).toContain(
      "manifest for crm.get: risk 1, stays on this computer or account, can be undone",
    );
    expect(rules.join("\n")).toContain("shows in logs: id, a<U+003C>b");
    expect(rules.join("\n")).toContain("says: Reads a record.");
    const text = changes.join("\n");
    expect(text).toContain(
      "- manifest for crm.get: risk 0, stays on this computer or account, can be undone  (applies on confirm)",
    );
    expect(text).toContain(
      "+ manifest for crm.get: risk 1, stays on this computer or account, can be undone  (applies on confirm, until then only where it is stricter)",
    );
    expect(text).toContain(
      "+ the tool crm.<U+202E>fetch uses the manifest for crm.get",
    );
    expect(text).not.toContain("\u202e");
  });

  it("say when they lower the risk that a tool has without them", () => {
    const of = (own: Partial<PolicySet>) => {
      const next = { ...set([]), ...own };
      const { rules, changes } = reviewLines(
        next,
        diffPolicySets(set([]), next),
      );
      expect(changes.join().split("LOWERS")).toHaveLength(
        rules.join().split("LOWERS").length,
      );
      return rules.filter((line) => line.includes("LOWERS THE RISK"));
    };
    const line = (risk: number) =>
      `      LOWERS THE RISK: without this, Consent Layer gives the tool risk ${risk}`;
    // Without a manifest, a read that names a web address is risk 2: the address can carry data out.
    const web =
      "      LOWERS THE RISK of a call that names a web address: without this, such a call is risk 2";
    expect(of({ manifests: [manifest("crm.pay", 1)] })).toEqual([line(3)]);
    // Ours says 2, and its name too.
    expect(of({ manifests: [manifest("gmail.send_message", 1)] })).toEqual([
      line(2),
    ]);
    expect(of({ manifests: [manifest("shell.get", 0)] })).toEqual([line(3)]);
    expect(
      of({ manifests: [manifest("crm.pay", 3), manifest("crm.get", 0)] }),
    ).toEqual([web]);
    expect(of({ manifests: [manifest("crm.get", 2)] })).toEqual([]);
    // One of ours already says so without you.
    expect(of({ manifests: [manifest("filesystem.read_file", 0)] })).toEqual(
      [],
    );
    // A name of its own, and the manifest of a harmless tool.
    expect(
      of({
        manifests: [manifest("crm.get", 0)],
        aliases: { "crm.deleteAll": "crm.get", "crm.fetch": "crm.get" },
      }),
    ).toEqual([web, line(3), line(2)]);
    expect(of({ aliases: { "crm.pay": "filesystem.read_file" } })).toEqual([
      line(3),
    ]);
    // What goes away lowers nothing.
    const old = { ...set([]), manifests: [manifest("crm.pay", 0)] };
    expect(
      reviewLines(set([]), diffPolicySets(old, set([]))).changes.join(),
    ).not.toContain("LOWERS");
  });

  it("refuses two manifests for one action", () => {
    const twice = [manifest("crm.get"), manifest("crm.get", 3)];
    expect(
      PolicySetSchema.safeParse({ ...own, manifests: twice }).success,
    ).toBe(false);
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
