/**
 * Asks the Rust daemon each question that a test asks our own code, at the same moment, so with the
 * same files on disk. The answers must be equal. Only `pnpm test:conformance` loads this file.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  constants,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, afterEach, expect, vi } from "vitest";

const { bin, out, here } = vi.hoisted(() => ({
  bin:
    process.env.CONFORMANCE_BIN ??
    `${import.meta.dirname}/../../../daemon/target/release/consent-layer-daemon`,
  /** Where to write the cases that every computer answers in the same way. */
  out: process.env.CONFORMANCE_OUT,
  here: { asked: 0, skipped: 0 },
}));

/** What JSON can carry. A property that is undefined counts as absent, on both sides. */
export function isJson(value: unknown, depth = 0): boolean {
  if (depth > 100) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "string") return value.isWellFormed();
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (Array.isArray(value)) return value.every((it) => isJson(it, depth + 1));
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  return Object.entries(value).every(
    ([key, it]) =>
      key.isWellFormed() && (it === undefined || isJson(it, depth + 1)),
  );
}
/** As JSON, without half characters: Rust has no text with one. */
export const plain = (value: unknown): unknown =>
  value === undefined
    ? null
    : JSON.parse(JSON.stringify(value), (_, it: unknown) =>
        typeof it === "string" ? it.toWellFormed() : it,
      );

/**
 * Asks one question and waits for the answer. A test calls our code and gets its answer at once, so
 * nothing here can be asynchronous: the daemon reads and writes two named pipes.
 */
let daemon: ((question: string) => string) | undefined;
function start(): (question: string) => string {
  const dir = mkdtempSync(join(tmpdir(), "consent-conformance-"));
  const [to, from] = ["to", "from"].map((name) => {
    const path = join(dir, name);
    execFileSync("mkfifo", [path]);
    return openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
  }) as [number, number];
  const child = spawn(bin!, ["conformance"], {
    stdio: [openSync(join(dir, "to"), "r"), from, "inherit"],
  });
  child.unref();
  process.once("exit", () => child.kill());
  rmSync(dir, { recursive: true });
  const nap = new Int32Array(new SharedArrayBuffer(4));
  const chunk = Buffer.alloc(65536);
  /** What `io` does, again and again until the pipe takes or has something. */
  const patiently = (io: () => number, until: number) => {
    for (;;)
      try {
        return io();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EAGAIN") throw err;
        if (Date.now() > until) throw new Error("no answer", { cause: err });
        Atomics.wait(nap, 0, 0, 0.05);
      }
  };
  return (question) => {
    const until = Date.now() + 30_000;
    const bytes = Buffer.from(`${question}\n`);
    for (let at = 0; at < bytes.length;)
      at += patiently(() => writeSync(to, bytes, at), until);
    const parts: Buffer[] = [];
    do {
      const n = patiently(() => readSync(from, chunk), until);
      parts.push(Buffer.from(chunk.subarray(0, n)));
    } while (parts.at(-1)!.at(-1) !== 10);
    return Buffer.concat(parts).toString("utf8");
  };
}

/** An error in the decision is ASK on both sides, but its text comes from the language. */
const comparable = (it: unknown): unknown =>
  (it as { rule_id?: unknown } | null)?.rule_id === "fail_closed"
    ? { ...(it as object), reason: "" }
    : it;

const different: string[] = [];
const inside = new AsyncLocalStorage<true>();
const personal = [homedir(), tmpdir(), userInfo().username, process.cwd()];

function ask(fn: string, args: unknown[], answer: unknown) {
  if (!args.every((it) => it === undefined || isJson(it))) {
    here.skipped++;
    return;
  }
  here.asked++;
  const question = JSON.stringify({ fn, args });
  let said: unknown;
  try {
    said = JSON.parse((daemon ??= start())(question));
  } catch (err) {
    daemon = undefined;
    said = String(err);
  }
  const ours = plain(answer);
  if (
    different.length < 5 &&
    !isDeepStrictEqual(comparable(said), comparable(ours))
  )
    different.push(
      `${question.slice(0, 3000)}\n  here:   ${JSON.stringify(ours).slice(0, 1500)}\n  daemon: ${JSON.stringify(said).slice(0, 1500)}`,
    );
  if (
    out &&
    question.length < 3000 &&
    !personal.some((it) => question.includes(it))
  )
    appendFileSync(out, `${JSON.stringify({ fn, args, answer: ours })}\n`);
}

/** `fn` that also asks the daemon. `args` makes its arguments plain. Calls inside it do not ask. */
export function second<A extends unknown[], R>(
  name: string,
  fn: (...args: A) => R,
  args: (...args: A) => unknown[] = (...all) => all,
): (...args: A) => R {
  return (...given) => {
    if (inside.getStore()) return fn(...given);
    const before = structuredCloneOr(args(...given));
    const settle = (answer: unknown) => ask(name, before, answer);
    let result: R;
    try {
      result = inside.run(true, () => fn(...given));
    } catch (err) {
      settle({ throws: true });
      throw err;
    }
    if (result instanceof Promise)
      return result.then((answer: unknown) => {
        settle(answer);
        return answer;
      }) as R;
    settle(result);
    return result;
  };
}
/** The arguments as they are now: a test can change them later. */
function structuredCloneOr(args: unknown[]): unknown[] {
  try {
    return structuredClone(args);
  } catch {
    return [() => undefined];
  }
}

afterEach(() => {
  expect(different.splice(0), "the daemon answers differently").toEqual([]);
});

afterAll(() => {
  writeSync(2, `asked the daemon ${here.asked}, left out ${here.skipped}\n`);
  // A test that asks nothing would pass whatever the daemon does.
  expect(here.asked).toBeGreaterThan(0);
});

/** `decide()` without its time limit, and at a time that both know, if the time counts at all. */
export const decideArgs = (
  action: unknown,
  context: { history?: readonly unknown[] } = {},
) => [action, { now: context.history?.length ? Date.now() : 0, ...context }];
