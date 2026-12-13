import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from "node:worker_threads";
import {
  type ProtectedCommandCheck,
  checkProtectedCommand,
} from "./protected-commands.js";
import {
  type ProtectedPathHit,
  type ProtectedPaths,
  findProtectedPath,
} from "./protected-paths.js";

/**
 * How long rules 1b and 1c may take for one decide() call, once a worker has it. They run in a
 * pool of worker threads, so the event loop (MCP traffic, the kill-switch poll) never waits on
 * them; past the budget the worker is stopped and the call fails closed.
 */
export const CHECK_BUDGET_MS = 50;
/** Workers checking calls side by side, calls that may wait for one, and for how long. */
const POOL_SIZE = 3;
const QUEUE_MAX = 32;
const QUEUE_WAIT_MS = 100;
/** How long a fresh worker may take to load (not part of any call's budget). */
const START_MS = 10_000;
const TAG = "consent-layer/protected-checks";
const SLOW = "check took too long";
// Never the error's message: it may quote the params.
const FAILED = "check failed";
const BUSY = "checks are busy";

/** Rules 1b and 1c for one call: worked out in the worker, then judged by decide(). */
export interface ProtectedChecks {
  /** Rule 1b: a protected path, or a read whose paths it could not check (DENY). */
  path?: ProtectedPathHit;
  /** Rule 1c, plus what rule 1b leaves for review (a write's unchecked path). */
  command: ProtectedCommandCheck;
  /**
   * Why the checks did not finish (out of time, a crash, busy), if they did not. decide() fails
   * closed on what is above; the gateway's re-check before running a due action tries again
   * later instead of deciding on it.
   */
  unfinished?: string;
}

export interface CheckInput {
  action: string;
  params: Record<string, unknown>;
  protected_paths?: ProtectedPaths | undefined;
  risk: number;
}

/** Rules 1b then 1c, on this thread. `pathsDone` runs once rule 1b has found nothing to deny. */
export function runProtectedChecks(
  { action, params, protected_paths: spec, risk }: CheckInput,
  pathsDone: () => void = () => {},
): ProtectedChecks {
  const path = spec ? findProtectedPath(params, spec, risk) : undefined;
  if (path && !path.review) return { path, command: {} };
  pathsDone();
  const command = checkProtectedCommand(action, params, spec, risk);
  if (!path || command.hit) return { command };
  const note = `couldn't check every path in "${path.param.slice(0, 64)}" (${path.unchecked}), needs your review`;
  return { command: { review: [note, ...(command.review ?? [])] } };
}

/**
 * What a call gets when its checks did not finish, for any reason (out of time, a crash, a
 * worker that would not start, params it could not be handed, the pool busy): a read (risk 0)
 * whose rule 1b had not finished is denied; anything else is asked about (`needs_review`).
 */
function unfinished(
  input: CheckInput,
  pathsDone: boolean,
  why: string,
): ProtectedChecks {
  return input.risk === 0 && !pathsDone
    ? {
        path: { param: "", what: "", unchecked: why },
        command: {},
        unfinished: why,
      }
    : { command: { review: [`${why}, needs your review`] }, unfinished: why };
}

interface Job {
  id: number;
  input: CheckInput;
  budgetMs: number;
  pathsDone: boolean;
  done: boolean;
  /** Waiting: how long it may wait. Running: its budget. */
  timer?: NodeJS.Timeout;
  resolve: (checks: ProtectedChecks) => void;
}

interface Slot {
  worker: Worker;
  ready: boolean;
  startTimer: NodeJS.Timeout;
  job?: Job;
}

/** From a worker: loaded; rule 1b done for call `id`; or its answer. */
interface Message {
  ready?: true;
  id?: number;
  paths?: true;
  checks?: ProtectedChecks;
}

export interface CheckPoolOptions {
  size?: number;
  queue?: number;
  waitMs?: number;
  /** Starts a worker (tests: one that crashes, hangs or never loads). */
  spawn?: () => Worker;
}

/**
 * Picks the worker entrypoint: from TS source (`tsx` in tests), keep `here`; in a bundle with a
 * sibling `protected-checks.mjs` next to `gateway.mjs`, use that lightweight worker so check
 * threads never load the full MCP gateway bundle; otherwise fall back to `here`.
 */
export function workerEntryFor(
  here: URL,
  exists: (url: URL) => boolean = existsSync,
): URL {
  if (here.pathname.endsWith(".ts")) return here;
  const dedicated = new URL("./protected-checks.mjs", here);
  return here.pathname !== dedicated.pathname && exists(dedicated)
    ? dedicated
    : here;
}

const here = new URL(import.meta.url);
/** From source (tests): the worker loads TypeScript through tsx, a dev dependency. */
const fromSource = here.pathname.endsWith(".ts");
const workerEntry = workerEntryFor(here);
const spawnChecker = () =>
  new Worker(workerEntry, {
    workerData: TAG,
    ...(fromSource
      ? {
          execArgv: [
            "--import",
            pathToFileURL(createRequire(here).resolve("tsx")).href,
          ],
        }
      : {}),
  });

/**
 * Worker threads that run rules 1b and 1c, one call each at a time. A call goes to an idle worker,
 * else waits in a queue of `queue`. A full queue turns it away at once, and so does waiting longer
 * than `waitMs` once the pool has loaded ("checks are busy"), so a flood of slow calls delays no
 * call past its budget plus `waitMs`. A worker that overruns its call's budget is stopped and
 * replaced at once; one that crashes or will not start is dropped. Never rejects.
 */
export class CheckPool {
  private readonly slots = new Set<Slot>();
  private readonly waiting: Job[] = [];
  /** A worker has loaded at least once: from then on, waiting is timed. */
  private loaded = false;
  /** A worker would not start: no more are started until the next call. */
  private startFailed = false;
  private nextId = 0;
  private readonly size: number;
  private readonly queue: number;
  private readonly waitMs: number;
  private readonly spawnWorker: () => Worker;

  constructor({
    size = POOL_SIZE,
    queue = QUEUE_MAX,
    waitMs = QUEUE_WAIT_MS,
    spawn = spawnChecker,
  }: CheckPoolOptions = {}) {
    this.size = size;
    this.queue = queue;
    this.waitMs = waitMs;
    this.spawnWorker = spawn;
  }

  run(input: CheckInput, budgetMs = CHECK_BUDGET_MS): Promise<ProtectedChecks> {
    return new Promise((resolve) => {
      const job: Job = {
        id: ++this.nextId,
        input,
        budgetMs,
        pathsDone: false,
        done: false,
        resolve,
      };
      if (this.waiting.length >= this.queue)
        return this.finish(job, unfinished(input, false, BUSY));
      this.startFailed = false;
      this.waiting.push(job);
      if (this.loaded) this.timeWait(job);
      this.pump();
    });
  }

  private timeWait(job: Job) {
    job.timer = setTimeout(() => {
      const at = this.waiting.indexOf(job);
      if (at >= 0) this.waiting.splice(at, 1);
      this.finish(job, unfinished(job.input, false, BUSY));
    }, this.waitMs);
  }

  private finish(job: Job, checks: ProtectedChecks) {
    if (job.done) return;
    job.done = true;
    clearTimeout(job.timer);
    job.resolve(checks);
  }

  private failWaiting(why: string) {
    for (const job of this.waiting.splice(0))
      this.finish(job, unfinished(job.input, false, why));
  }

  private pump() {
    if (this.waiting.length > 0)
      while (this.slots.size < this.size && !this.startFailed) this.spawn();
    for (;;) {
      const slot = [...this.slots].find((s) => s.ready && !s.job);
      const job = slot && this.waiting.shift();
      if (!slot || !job) return;
      slot.job = job;
      clearTimeout(job.timer);
      job.timer = setTimeout(() => this.drop(slot, SLOW), job.budgetMs);
      try {
        slot.worker.postMessage({ id: job.id, input: job.input });
      } catch {
        slot.job = undefined;
        this.finish(job, unfinished(job.input, false, FAILED));
      }
    }
  }

  private spawn() {
    let worker: Worker;
    try {
      worker = this.spawnWorker();
    } catch {
      this.startFailed = true;
      if (this.slots.size === 0) this.failWaiting(FAILED);
      return;
    }
    const slot: Slot = {
      worker,
      ready: false,
      startTimer: setTimeout(() => this.drop(slot, FAILED), START_MS),
    };
    this.slots.add(slot);
    worker.on("message", (m: Message) => this.receive(slot, m));
    worker.on("error", () => this.drop(slot, FAILED));
    worker.on("exit", () => this.drop(slot, FAILED));
    // Idle, it does not keep the process alive; a call in flight does, through its timer. (After
    // the listeners: adding a "message" listener refs the worker again.)
    worker.unref();
  }

  private receive(slot: Slot, m: Message) {
    if (!this.slots.has(slot)) return;
    if (m.ready) {
      clearTimeout(slot.startTimer);
      slot.ready = true;
      if (!this.loaded) {
        this.loaded = true;
        for (const job of this.waiting) this.timeWait(job);
      }
      return this.pump();
    }
    const job = slot.job;
    if (!job || m.id !== job.id) return;
    if (m.paths) {
      job.pathsDone = true;
      return;
    }
    slot.job = undefined;
    this.finish(job, m.checks ?? unfinished(job.input, job.pathsDone, FAILED));
    this.pump();
  }

  /** The worker overran, crashed or would not start: it is gone, and the call it had fails closed. */
  private drop(slot: Slot, why: string) {
    if (!this.slots.delete(slot)) return;
    clearTimeout(slot.startTimer);
    void slot.worker.terminate();
    if (slot.job)
      this.finish(
        slot.job,
        unfinished(slot.job.input, slot.job.pathsDone, why),
      );
    if (!slot.ready) {
      // No respawn loop: the next call tries again.
      this.startFailed = true;
      if (this.slots.size === 0) this.failWaiting(why);
    }
    // Stopped for overrunning: its replacement loads now, not when the next call comes.
    if (why === SLOW && !this.startFailed) this.spawn();
    this.pump();
  }
}

const pool = new CheckPool();

/**
 * Rules 1b and 1c for one call, in the worker pool under `budgetMs` (from when a worker takes the
 * call). Never rejects: a check that does not finish fails closed (see unfinished()).
 */
export const protectedChecks = (
  input: CheckInput,
  budgetMs = CHECK_BUDGET_MS,
): Promise<ProtectedChecks> => pool.run(input, budgetMs);

// The worker: answers one call at a time, saying as soon as rule 1b has nothing to deny.
if (!isMainThread && workerData === TAG && parentPort) {
  const port = parentPort;
  port.on("message", ({ id, input }: { id: number; input: CheckInput }) => {
    let checks: ProtectedChecks | undefined;
    try {
      checks = runProtectedChecks(input, () =>
        port.postMessage({ id, paths: true }),
      );
    } catch {
      // answered below without checks: fails closed
    }
    port.postMessage({ id, checks });
  });
  // Run both rules once before saying it is ready, so a call never pays for their first,
  // unoptimised run (loading is not part of any call's budget).
  try {
    runProtectedChecks({
      action: "shell.exec",
      params: {
        command: "cd ./a && cat ~/b.key | node -e \"import('./c.js')\"",
        path: "./d/[e]*",
      },
      protected_paths: {
        base_dir: "/",
        home_dir: "/",
        paths: [{ path: "/0/f.key", label: "f" }],
        cli_files: ["/0/g.js"],
      },
      risk: 1,
    });
  } catch {
    // only a warm-up
  }
  // Defer until the entire entrypoint module graph finishes evaluating and the worker enters
  // its event loop, so bundled modules after this file never eat the first call's budget.
  setImmediate(() => port.postMessage({ ready: true }));
}
