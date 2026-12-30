import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { gatewayHash } from "./api.js";
import { policySetHash } from "./policy-set.js";
import {
  gatewayMessage,
  policyMessage,
  reviewLines,
  diffPolicySets,
} from "./policy-review.js";

const hash = (message: string) =>
  createHash("sha256").update(message).digest("hex");

describe("the phone and the terminal review the same data", () => {
  it("includes the reviewed gateway state and both sightings", () => {
    const gateway = {
      id: "g",
      confirmed: true,
      first_seen_at: "a",
      last_seen_at: "b",
      confirmed_at: "ignored",
    };
    expect(hash(gatewayMessage(gateway))).toBe(gatewayHash(gateway));
    expect(gatewayMessage(gateway)).not.toContain("ignored");
  });

  it("hashes rules without server metadata and describes the local diff", () => {
    const old = {
      policies: [],
      limits: [
        { id: "daily", action: "mail.send", per: "day" as const, max: 10 },
      ],
    };
    const next = {
      policies: [
        { id: "team", action: "mail.send", effect: "delay" as const, when: [] },
      ],
      limits: [],
    };
    expect(hash(policyMessage({ ...next, ...{ id: "metadata" } }))).toBe(
      policySetHash(next),
    );
    const lines = reviewLines(next, diffPolicySets(old, next));
    expect(lines.rules.join(" ")).toContain("team");
    expect(lines.changes.join(" ")).toContain('- limit "daily"');
    expect(lines.changes.join(" ")).toContain("+ delay");
  });

  it("says how many people an ask policy needs", () => {
    const policies = [
      {
        id: "pay",
        action: "bank.*",
        effect: "ask" as const,
        when: [],
        people: 2,
      },
    ];
    const next = { policies, limits: [] };
    const none = { policies: [], limits: [] };
    expect(reviewLines(next, diffPolicySets(none, next)).changes).toEqual([
      '  + ask policy "pay" on bank.*  (applies now)',
      "      2 different people must approve",
    ]);
  });
});
