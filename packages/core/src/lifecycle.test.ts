import { describe, expect, it } from "vitest";
import {
  ACTION_STATUSES,
  IllegalTransitionError,
  actionOutcome,
  assertTransition,
  canTransition,
  isTerminal,
  statusesThatCanBecome,
} from "./lifecycle.js";

const LEGAL = [
  ["proposed", "executing"],
  ["proposed", "staged"],
  ["proposed", "pending_approval"],
  ["proposed", "denied"],
  ["staged", "cancelled"],
  ["staged", "executing"],
  ["pending_approval", "approved"],
  ["pending_approval", "denied"],
  ["pending_approval", "expired"],
  ["pending_approval", "cancelled"],
  ["approved", "executing"],
  ["executing", "done"],
  ["executing", "failed"],
] as const;

describe("what an agent may know of an action", () => {
  it("is how it ended, and until then only that it waits: not that you approved it", () => {
    expect(
      Object.fromEntries(ACTION_STATUSES.map((it) => [it, actionOutcome(it)])),
    ).toEqual({
      ...{
        proposed: "waiting",
        staged: "waiting",
        pending_approval: "waiting",
      },
      ...{ approved: "waiting", executing: "waiting" },
      ...{ done: "done", failed: "failed", denied: "denied" },
      ...{ cancelled: "cancelled", expired: "expired" },
    });
  });
});

describe("action lifecycle", () => {
  it("allows exactly the PLAN.md transitions (plus kill switch on pending_approval)", () => {
    const legal = new Set(LEGAL.map(([a, b]) => `${a}->${b}`));
    for (const from of ACTION_STATUSES) {
      for (const to of ACTION_STATUSES) {
        expect(canTransition(from, to), `${from} -> ${to}`).toBe(
          legal.has(`${from}->${to}`),
        );
      }
    }
  });

  it("throws on an illegal transition, naming both ends", () => {
    expect(() => assertTransition("done", "executing")).toThrow(
      IllegalTransitionError,
    );
    expect(() => assertTransition("cancelled", "executing")).toThrow(
      "cancelled -> executing",
    );
    expect(() => assertTransition("expired", "approved")).toThrow();
    expect(() => assertTransition("staged", "executing")).not.toThrow();
  });

  it("knows the terminal states", () => {
    expect(ACTION_STATUSES.filter(isTerminal).sort()).toEqual(
      ["cancelled", "denied", "done", "expired", "failed"].sort(),
    );
  });

  it("lists the statuses a bulk update may move", () => {
    expect(statusesThatCanBecome("cancelled").sort()).toEqual([
      "pending_approval",
      "staged",
    ]);
    expect(statusesThatCanBecome("failed")).toEqual(["executing"]);
  });
});
