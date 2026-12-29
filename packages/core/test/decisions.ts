/**
 * Makes daemon/tests/decisions.jsonl, the decision tables of our tests as JSON, from the cases that
 * second-opinion.ts wrote down: every decision once, and up to 200 of every other function. The
 * order and the choice are the same each time. `pnpm --filter @consent-layer/core export:decisions`.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [from, to] = process.argv.slice(2) as [string, string];
const most = (fn: string) => (fn === "decide" ? Infinity : 200);
const key = (line: string) => createHash("sha256").update(line).digest("hex");

const byFunction = new Map<string, Set<string>>();
for (const line of readFileSync(from, "utf8").split("\n").filter(Boolean)) {
  const { fn } = JSON.parse(line) as { fn: string };
  byFunction.set(fn, (byFunction.get(fn) ?? new Set()).add(line));
}
const lines = [...byFunction.keys()]
  .sort()
  .flatMap((fn) =>
    [...byFunction.get(fn)!]
      .sort((a, b) => key(a).localeCompare(key(b)))
      .slice(0, most(fn)),
  );
writeFileSync(to, `${lines.join("\n")}\n`);
for (const [fn, all] of byFunction)
  console.log(`${fn}: ${Math.min(all.size, most(fn))} of ${all.size}`);
