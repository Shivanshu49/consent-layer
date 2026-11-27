import { describe, expect, it } from "vitest";
import { ref } from "./enrollments.js";
import { FailureTally } from "./failures.js";

describe("FailureTally", () => {
  it("counts per key per minute and starts again each minute", () => {
    const tally = new FailureTally();
    const t0 = Date.UTC(2026, 10, 27, 12, 0, 5);
    expect(tally.record("a", t0)).toBe(1);
    expect(tally.record("a", t0 + 1000)).toBe(2);
    expect(tally.record("b", t0 + 2000)).toBe(1);
    expect(tally.record("a", t0 + 60_000)).toBe(1);
  });

  it("drains only minutes that have ended, unless asked for all", () => {
    const tally = new FailureTally();
    const t0 = Date.UTC(2026, 10, 27, 12, 0, 5);
    tally.record("a", t0);
    tally.record("a", t0 + 3000);
    tally.record("a", t0 + 60_000);
    expect(tally.drain(t0 + 10_000)).toEqual([]);
    expect(tally.drain(t0 + 60_000)).toEqual([
      {
        key: "a",
        count: 2,
        first_at: new Date(t0).toISOString(),
        last_at: new Date(t0 + 3000).toISOString(),
        window: new Date(Date.UTC(2026, 10, 27, 12, 0)).toISOString(),
      },
    ]);
    expect(tally.drain(t0 + 60_000)).toEqual([]);
    expect(tally.drain(t0 + 60_000, true)).toHaveLength(1);
  });

  it("refers to ids by a short hash, never the id", () => {
    expect(ref("session-1")).toMatch(/^[0-9a-f]{16}$/);
    expect(ref("session-1")).not.toContain("session");
  });
});
