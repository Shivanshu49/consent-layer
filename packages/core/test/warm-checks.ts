import { protectedChecks } from "../src/protected-checks.js";

/**
 * Until all three workers of the pool answer for real. Before that, a call can go to the first one
 * while the others still load TypeScript through tsx, which takes the CPU from its 50 ms (or, after
 * an overrun, it is told "checks are busy").
 */
export const warmChecks = async () => {
  const read = () =>
    protectedChecks({ action: "fs.read", params: { path: "a" }, risk: 0 });
  while (
    (await Promise.all([read(), read(), read()])).some((c) => c.unfinished)
  );
};
