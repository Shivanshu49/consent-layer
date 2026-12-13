import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { beforeAll, describe, expect, it } from "vitest";
import { type ProposedAction, decide } from "./decide.js";
import type { Manifest, Risk } from "./manifest.js";
import {
  CHECK_BUDGET_MS,
  type CheckInput,
  CheckPool,
  workerEntryFor,
} from "./protected-checks.js";
import type { ProtectedPaths } from "./protected-paths.js";

const home = "/nonexistent-consent-test/home";
const work = "/nonexistent-consent-test/work";
const spec: ProtectedPaths = {
  base_dir: work,
  home_dir: home,
  paths: [
    {
      path: `${home}/.config/consent-layer/approver.key`,
      label: "the approver secret file",
    },
    { path: `${work}/state`, label: "Consent Layer's state directory" },
  ],
};
const manifest = (action: string, risk: Risk): Manifest => ({
  action,
  risk,
  reversible: risk < 2,
  external: false,
  affects: ["data"],
  description: "test",
});
const call = (
  action: string,
  risk: Risk,
  params: Record<string, unknown>,
): ProposedAction => ({
  manifest: manifest(action, risk),
  params,
  provenance: "agent",
});
/**
 * Until all three workers answer for real, not "checks are busy" while they reload after an
 * overrun (loading TypeScript through tsx is slow, more so on a busy machine).
 */
const warm = async () => {
  const read = () =>
    decide(call("fs.read", 0, { path: "notes.txt" }), {
      protected_paths: spec,
    });
  while (
    (await Promise.all([read(), read(), read()])).some(
      (d) => d.decision !== "ALLOW",
    )
  );
};
const timed = async (action: ProposedAction) => {
  // Loading a worker (after one was stopped) is not part of any call's budget.
  await warm();
  const start = performance.now();
  const decision = await decide(action, { protected_paths: spec });
  return { ...decision, ms: performance.now() - start };
};
/** The budget, plus room for posting the call to the worker and a late timer on a busy machine. */
const WITHIN = CHECK_BUDGET_MS + 100;

/** 40 strings of 60 KB: more than rule 1c gets through in the budget (rule 1b: none is a path). */
const lotsOfCommands = Array.from({ length: 40 }, () => "x/ ".repeat(20_000));
/** 1,000 paths of 4,000 bytes: more than rule 1b resolves in the budget. */
const lotsOfLongPaths = Array.from(
  { length: 1000 },
  (_, i) => `/${i}/${"ab/".repeat(1330)}`,
);

beforeAll(warm);

describe("decide(): rules 1b and 1c under a time budget, off the main thread", () => {
  it('answers "eval "×13000 within the budget (it was quadratic)', async () => {
    const result = await timed(
      call("shell.exec", 3, { command: "eval ".repeat(13_000) }),
    );
    expect(result).toMatchObject({
      decision: "ASK",
      rule_id: "needs_review",
    });
    expect(result.ms).toBeLessThan(WITHIN);
  });

  it("answers a 1 MB path-looking read within the budget: never resolved, denied", async () => {
    const result = await timed(
      call("fs.read", 0, { uri: `/${"a/".repeat(500_000)}` }),
    );
    expect(result).toEqual({
      decision: "DENY",
      rule_id: "protected_path",
      reason:
        'Blocked: couldn\'t check every path in "uri" (one is longer than 4,096 bytes), so it does not run.',
      ms: result.ms,
    });
    expect(result.ms).toBeLessThan(WITHIN);
  });

  it("answers 1,000 paths of 900 bytes within the budget, and still denies the protected one", async () => {
    const paths = [
      ...Array.from({ length: 999 }, (_, i) => `/${i}/${"a/".repeat(448)}`),
      "~/.config/consent-layer/approver.key",
    ];
    const result = await timed(call("fs.read_many", 0, { paths }));
    // Denied for the key, or (on a slow machine) because the check ran out of time.
    expect(result.decision).toBe("DENY");
    expect(result.ms).toBeLessThan(WITHIN);
  });

  it("denies a read whose paths it could not check in time", async () => {
    const result = await timed(
      call("fs.read_many", 0, { paths: lotsOfLongPaths }),
    );
    expect(result).toMatchObject({
      decision: "DENY",
      rule_id: "protected_path",
      reason:
        "Blocked: couldn't check every path (check took too long), so it does not run.",
    });
    expect(result.ms).toBeLessThan(WITHIN);
  });

  it("asks about a write or a command it could not check in time", async () => {
    const write = await timed(
      call("fs.write_many", 2, { paths: lotsOfLongPaths }),
    );
    // 4 MB of paths is also too large to show in full: that note follows the timeout's.
    expect(write).toMatchObject({ decision: "ASK", rule_id: "needs_review" });
    expect(write.reason).toMatch(
      /^Check took too long, needs your review; too large to review/,
    );
    const command = await timed(
      call("shell.exec", 3, { command: lotsOfCommands }),
    );
    expect(command).toMatchObject({
      decision: "ASK",
      rule_id: "needs_review",
    });
    expect(Math.max(write.ms, command.ms)).toBeLessThan(WITHIN);
  });

  it("keeps the event loop free while a hostile call is checked (timers such as the kill-switch poll run)", async () => {
    let last = performance.now();
    let worst = 0;
    let ticks = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
      ticks += 1;
    }, 2);
    try {
      await Promise.all([
        decide(call("shell.exec", 3, { command: lotsOfCommands })),
        decide(call("fs.read_many", 0, { paths: lotsOfLongPaths }), {
          protected_paths: spec,
        }),
      ]);
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(10);
    expect(worst).toBeLessThan(50);
  });

  it("still answers properly after a worker was stopped for running out of time", async () => {
    await timed(call("fs.read_many", 0, { paths: lotsOfLongPaths }));
    await warm();
    expect(
      await decide(call("fs.read", 0, { path: ".env" }), {
        protected_paths: spec,
      }),
    ).toEqual({
      decision: "DENY",
      rule_id: "protected_path",
      reason:
        'Blocked: "path" points at a .env file, which agents may not read or change.',
    });
  });

  it("answers calls made at the same time, each on its own", async () => {
    await warm();
    const [denied, allowed] = await Promise.all([
      decide(call("fs.read", 0, { path: "state/proposals.json" }), {
        protected_paths: spec,
      }),
      decide(call("fs.read", 0, { path: "notes.txt" }), {
        protected_paths: spec,
      }),
    ]);
    expect(denied.rule_id).toBe("protected_path");
    expect(allowed.decision).toBe("ALLOW");
  });

  it("denies a read, and asks about a write, whose params cannot be handed to the worker", async () => {
    await warm();
    const params = { path: () => "not data" };
    expect(
      await decide(call("fs.read", 0, params), { protected_paths: spec }),
    ).toEqual({
      decision: "DENY",
      rule_id: "protected_path",
      reason:
        "Blocked: couldn't check every path (check failed), so it does not run.",
    });
    expect(
      await decide(call("fs.write", 2, params), { protected_paths: spec }),
    ).toMatchObject({
      decision: "ASK",
      rule_id: "needs_review",
      reason: "Check failed, needs your review.",
    });
  });

  it("skips the worker on the kill switch", async () => {
    expect(
      (
        await decide(call("fs.read_many", 0, { paths: lotsOfLongPaths }), {
          kill_switch: true,
        })
      ).rule_id,
    ).toBe("kill_switch");
  });
});

/** Stand-in workers (CommonJS, eval): load, then do `onCall` with each call `m`. */
const workerThat =
  (onCall: string, load = "parentPort.postMessage({ ready: true });") =>
  () =>
    new Worker(
      `const { parentPort } = require("node:worker_threads"); ${load} parentPort.on("message", (m) => { ${onCall} });`,
      { eval: true },
    );
const HANGS = workerThat("");
const CRASHES = workerThat('throw new Error("boom");');
const EXITS = workerThat("process.exit(1);");
const NEVER_LOADS = workerThat("", 'throw new Error("boom");');
const CRASHES_AFTER_PATHS = workerThat(
  'parentPort.postMessage({ id: m.id, paths: true }); setTimeout(() => { throw new Error("boom"); }, 20);',
);
const HANGS_AFTER_PATHS = workerThat(
  "parentPort.postMessage({ id: m.id, paths: true });",
);

const readInput: CheckInput = {
  action: "fs.read",
  params: { path: "notes.txt" },
  protected_paths: spec,
  risk: 0,
};
const writeInput: CheckInput = { ...readInput, action: "fs.write", risk: 2 };
const denied = (why: string) => ({
  path: { param: "", what: "", unchecked: why },
  command: {},
  unfinished: why,
});
const reviewed = (why: string) => ({
  command: { review: [`${why}, needs your review`] },
  unfinished: why,
});

describe("a check that does not finish: a read whose rule 1b did not finish is denied, whatever the cause", () => {
  // Only running out of time needs a short budget; a crash must not race it on a busy machine.
  it.each([
    ["it runs out of time", HANGS, 30, "check took too long"],
    ["the worker crashes", CRASHES, 5000, "check failed"],
    ["the worker exits", EXITS, 5000, "check failed"],
    ["the worker never loads", NEVER_LOADS, 5000, "check failed"],
  ] as const)(
    "%s: the read is denied, the write asked about",
    async (_, spawn, budget, why) => {
      // Waiting is not what this is about: the replacements may load slowly on a busy machine.
      const pool = new CheckPool({ spawn, waitMs: 60_000 });
      expect(await pool.run(readInput, budget)).toEqual(denied(why));
      expect(await pool.run(writeInput, budget)).toEqual(reviewed(why));
    },
  );

  it.each([
    ["ran out of time", HANGS_AFTER_PATHS, 50, "check took too long"],
    ["crashed", CRASHES_AFTER_PATHS, 5000, "check failed"],
  ] as const)(
    "asks about a read whose rule 1b had finished when the worker %s",
    async (_, spawn, budget, why) => {
      const pool = new CheckPool({ spawn, waitMs: 60_000 });
      expect(await pool.run(readInput, budget)).toEqual(reviewed(why));
    },
  );
});

describe("a replacement worker that will not start (fifth review, L6)", () => {
  it("is no crash: the overrun's call fails closed, and so does the next", async () => {
    let started = 0;
    const pool = new CheckPool({
      size: 1,
      waitMs: 60_000,
      spawn: () => {
        if (started++ === 0) return HANGS();
        throw new Error("no more threads");
      },
    });
    // The overrun's timer starts the replacement, which throws: caught, not an uncaught error.
    expect(await pool.run(writeInput, 30)).toEqual(
      reviewed("check took too long"),
    );
    expect(await pool.run(readInput, 30)).toEqual(denied("check failed"));
    expect(started).toBe(3);
  });
});

describe("the pool is bounded: 3 workers, 32 waiting, 100 ms of waiting", () => {
  it("turns a call away at once, without queueing it, when the queue is full", async () => {
    const pool = new CheckPool({ size: 1, queue: 2, spawn: HANGS });
    const held = [1, 2, 3].map(() => pool.run(writeInput, 300));
    const start = performance.now();
    expect(await pool.run(readInput, 300)).toEqual(denied("checks are busy"));
    expect(await pool.run(writeInput, 300)).toEqual(
      reviewed("checks are busy"),
    );
    expect(performance.now() - start).toBeLessThan(50);
    await Promise.all(held);
  });

  it("turns a call away once it has waited its wait", async () => {
    const pool = new CheckPool({ size: 1, waitMs: 50, spawn: HANGS });
    const busy = pool.run(writeInput, 300);
    await sleep(30); // loaded: from now on, waiting is timed
    const start = performance.now();
    expect(await pool.run(writeInput, 300)).toEqual(
      reviewed("checks are busy"),
    );
    // Turned away, not served after the first call's 300 ms ("check took too long").
    expect(performance.now() - start).toBeGreaterThanOrEqual(45);
    await busy;
  });

  it("holds up a normal call no more than the budget plus 100 ms during a flood, and the event loop keeps running", async () => {
    await warm();
    let last = performance.now();
    let worst = 0;
    let ticks = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
      ticks += 1;
    }, 2);
    try {
      // 60 KB of `x;` is more than rule 1c gets through in its budget.
      const hostile = call("shell.exec", 3, { command: "x;".repeat(30_000) });
      const flood = Array.from({ length: 60 }, () =>
        decide(hostile, { protected_paths: spec }),
      );
      await sleep(10);
      const start = performance.now();
      const normal = await decide(call("fs.read", 0, { path: "notes.txt" }), {
        protected_paths: spec,
      });
      const ms = performance.now() - start;
      const answers = await Promise.all(flood);
      expect(ms).toBeLessThan(CHECK_BUDGET_MS + 100);
      // A real answer, or turned away (fail closed): never held up.
      expect(
        normal.decision === "ALLOW" ||
          normal.reason.includes("checks are busy"),
      ).toBe(true);
      expect(answers.every((a) => a.decision === "ASK")).toBe(true);
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(10);
    expect(worst).toBeLessThan(50);
  });
});

describe("cold worker module startup does not consume the per-check budget", () => {
  it("waits until the worker entrypoint finishes loading before starting the 50 ms check timer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "consent-worker-boot-"));
    const entry = join(dir, "bundle-like.ts");
    const checksUrl = pathToFileURL(
      join(import.meta.dirname, "protected-checks.ts"),
    ).href;
    const tsxUrl = pathToFileURL(
      createRequire(import.meta.url).resolve("tsx"),
    ).href;
    writeFileSync(
      entry,
      [
        'import { isMainThread } from "node:worker_threads";',
        `import ${JSON.stringify(checksUrl)};`,
        "if (!isMainThread) {",
        "  const until = performance.now() + 80;",
        "  while (performance.now() < until);",
        "}",
      ].join("\n"),
    );
    try {
      const pool = new CheckPool({
        size: 1,
        spawn: () =>
          new Worker(pathToFileURL(entry), {
            workerData: "consent-layer/protected-checks",
            execArgv: ["--import", tsxUrl],
          }),
      });
      expect(await pool.run(readInput, CHECK_BUDGET_MS)).toEqual({
        command: {},
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers a sibling protected-checks.mjs worker only for built non-worker bundles", () => {
    const yes = () => true;
    const no = () => false;
    expect(
      workerEntryFor(new URL("file:///app/protected-checks.ts"), yes).href,
    ).toBe("file:///app/protected-checks.ts");
    expect(
      workerEntryFor(new URL("file:///app/dist/gateway.mjs"), yes).href,
    ).toBe("file:///app/dist/protected-checks.mjs");
    expect(
      workerEntryFor(new URL("file:///app/dist/gateway.mjs"), no).href,
    ).toBe("file:///app/dist/gateway.mjs");
    expect(
      workerEntryFor(new URL("file:///app/dist/protected-checks.mjs"), yes)
        .href,
    ).toBe("file:///app/dist/protected-checks.mjs");
  });
});
