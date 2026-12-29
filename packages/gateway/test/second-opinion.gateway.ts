/** The provenance tracker asks the daemon too: everything that a session did so far, each time. */
import { vi } from "vitest";
import { second } from "../../core/test/second-opinion.js";

vi.mock("../src/provenance.js", async (original) => {
  const it = await original<typeof import("../src/provenance.js")>();
  const createProvenanceTracker: typeof it.createProvenanceTracker = (
    options = {},
    now = Date.now,
  ) => {
    let time = 0;
    const tracker = it.createProvenanceTracker(options, () => time);
    const sessions = new Map<string, unknown[]>();
    const add = (key: string, event: object) => {
      time = now();
      const events = sessions.get(key) ?? [];
      sessions.set(key, [...events, { ...event, now: time }]);
    };
    const { max_result_chars, max_session_chars, ...taint } = options;
    const ask = second(
      "provenance",
      (...[, , ...args]: [unknown, unknown, ...Parameters<typeof tracker.check>]) =>
        tracker.check(...args),
      (options, events) =>
        // The daemon has no other limits than the usual ones.
        max_result_chars ?? max_session_chars
          ? [() => undefined]
          : [options, events],
    ); // prettier-ignore
    return {
      check: (key, params, turn) => {
        add(key, { params, turn });
        return ask(taint, sessions.get(key), key, params, turn);
      },
      record: (key, source, result, turn) => {
        add(key, { source, result, turn });
        tracker.record(key, source, result, turn);
      },
    };
  };
  return { ...it, createProvenanceTracker };
});
