import { expect, it } from "vitest";
import { loadTest } from "./load.js";

// The load test in small: with 20 calls at once, each one gets its own right answer, and the audit
// log has all of them. The times are in docs/performance.md, not here: a CI machine has others.
it("answers every call under load, and keeps the audit chain whole", async () => {
  const { rows, audit } = await loadTest({
    calls: 100,
    atOnce: [20],
    old: 1000,
  });
  expect(rows).toHaveLength(5);
  for (const row of rows) expect(row, row.call).toMatchObject({ wrong: 0 });
  expect(audit.valid).toBe(true);
  // Four rows of 100 through the gateway: a read is proposed and done, a send only proposed.
  expect(audit.events).toBeGreaterThanOrEqual(600);
});
