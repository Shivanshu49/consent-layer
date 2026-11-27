/** Failed passkey proofs counted per key per minute before failures get 429. */
export const FAILURES_PER_MIN = 10;

export interface FailureSummary {
  key: string;
  count: number;
  first_at: string;
  last_at: string;
  /** The minute, as an ISO timestamp. */
  window: string;
}

/**
 * Failed passkey proofs, counted per key (a session, a passkey) per minute. Only failures count:
 * a correct proof is never counted or refused, so failing on purpose (an agent driving the
 * same browser, or anyone who knows a passkey's id) cannot lock the user out. The count bounds
 * what failures cost: past FAILURES_PER_MIN a minute they get 429 and one summary instead of a
 * record each. Keys are real sessions and existing passkeys only (junk is refused before it is
 * counted), so the map stays small.
 */
export class FailureTally {
  private readonly windows = new Map<
    number,
    Map<string, { count: number; first: number; last: number }>
  >();

  /** Counts one failure for `key` at `at`; returns its count in that minute. */
  record(key: string, at: number): number {
    const minute = Math.floor(at / 60_000);
    let keys = this.windows.get(minute);
    if (!keys) {
      keys = new Map();
      this.windows.set(minute, keys);
    }
    const seen = keys.get(key) ?? { count: 0, first: at, last: at };
    seen.count += 1;
    seen.last = at;
    keys.set(key, seen);
    return seen.count;
  }

  /** One summary per key for every minute that has ended by `now` (or every minute, with `all`). */
  drain(now: number, all = false): FailureSummary[] {
    const current = Math.floor(now / 60_000);
    const out: FailureSummary[] = [];
    for (const [minute, keys] of [...this.windows].sort(([a], [b]) => a - b)) {
      if (!all && minute >= current) continue;
      this.windows.delete(minute);
      for (const [key, t] of keys)
        out.push({
          key,
          count: t.count,
          first_at: new Date(t.first).toISOString(),
          last_at: new Date(t.last).toISOString(),
          window: new Date(minute * 60_000).toISOString(),
        });
    }
    return out;
  }
}
