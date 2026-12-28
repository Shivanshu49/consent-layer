/**
 * A circuit breaker for each tool. A tool that does not answer several times in a row gets no more
 * calls for a while. Then one call may try it, and the next wait is longer if that one fails too.
 */
export interface CircuitOptions {
  /** Calls in a row without an answer before the tool gets a pause. */
  failures?: number;
  firstMs?: number;
  maxMs?: number;
}

export function createCircuits(
  { failures = 5, firstMs = 30_000, maxMs = 300_000 }: CircuitOptions = {},
  now: () => number = () => performance.now(),
) {
  const tools = new Map<string, { failed: number; until: number }>();
  return {
    /** How long this call has to wait, in ms. 0: it may run. */
    wait(tool: string): number {
      const state = tools.get(tool);
      if (!state || state.failed < failures) return 0;
      const left = state.until - now();
      if (left > 0) return left;
      // This one tries it. The others wait for its result, or for a call that never comes to run.
      state.until = now() + firstMs;
      return 0;
    },
    answered(tool: string) {
      tools.delete(tool);
    },
    /** Returns the pause that starts now, in ms, or 0. */
    failed(tool: string): number {
      const failed = (tools.get(tool)?.failed ?? 0) + 1;
      const pause =
        failed < failures
          ? 0
          : Math.min(maxMs, firstMs * 2 ** (failed - failures));
      tools.set(tool, { failed, until: now() + pause });
      return pause;
    },
  };
}
