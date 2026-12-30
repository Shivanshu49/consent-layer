/** PLAN.md section 4 action lifecycle. `decided` is a column, not a status (AGENTS.md). */
export const ACTION_STATUSES = [
  "proposed",
  "executing",
  "done",
  "failed",
  "staged",
  "cancelled",
  "pending_approval",
  "approved",
  "denied",
  "expired",
] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

/** The only legal moves. Kill switch: staged and pending_approval -> cancelled. */
const TRANSITIONS: Readonly<Record<ActionStatus, readonly ActionStatus[]>> = {
  proposed: ["executing", "staged", "pending_approval", "denied"],
  staged: ["cancelled", "executing"],
  pending_approval: ["approved", "denied", "expired", "cancelled"],
  approved: ["executing"],
  executing: ["done", "failed"],
  done: [],
  failed: [],
  cancelled: [],
  denied: [],
  expired: [],
};

export class IllegalTransitionError extends Error {
  constructor(
    readonly from: ActionStatus,
    readonly to: ActionStatus,
  ) {
    super(`Illegal action transition: ${from} -> ${to}`);
    this.name = "IllegalTransitionError";
  }
}

export const isTerminal = (status: ActionStatus): boolean =>
  TRANSITIONS[status].length === 0;

export const canTransition = (from: ActionStatus, to: ActionStatus): boolean =>
  TRANSITIONS[from].includes(to);

/** What an agent may know of an action: how it ended, or that it did not end yet. */
export const ACTION_OUTCOMES = [
  "waiting",
  "done",
  "failed",
  "denied",
  "cancelled",
  "expired",
] as const;
export type ActionOutcome = (typeof ACTION_OUTCOMES)[number];

/** That you approved it is not among them: until it ends, it waits. */
export const actionOutcome = (status: ActionStatus): ActionOutcome =>
  ACTION_OUTCOMES.find((it) => it === status) ?? "waiting";

/** Throws IllegalTransitionError unless `from -> to` is in the lifecycle. */
export function assertTransition(from: ActionStatus, to: ActionStatus): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}

/** Every status that may move to `to`, for bulk updates that must respect the same table. */
export const statusesThatCanBecome = (to: ActionStatus): ActionStatus[] =>
  ACTION_STATUSES.filter((from) => canTransition(from, to));
