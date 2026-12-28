/**
 * Asks Consent Layer before a function of your AI agent runs.
 *
 *     const consent = new Consent("invoice-agent");
 *     const send = consent.tool("gmail.send_message", sendMail, { wait: 300 });
 *     await send({ to: "ada@example.com", subject: "Invoice" });
 *
 * The user approves on a paired phone or in the terminal. This package cannot approve anything. If
 * it cannot get an answer, the function does not run.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify, types } from "node:util";
import { z } from "zod";

const execute = promisify(execFile);

const Decision = z.strictObject({
  decision: z.enum(["run", "wait", "deny"]),
  reason: z.string().default(""),
  /** The action, as in the app and in `consent-layer approve <id>`. */
  id: z.string().optional(),
  /** When a delayed call can run. */
  retry_at: z.iso.datetime({ offset: true }).optional(),
});
/** What Consent Layer says about one call. If it is "run", run exactly this call, once. */
export type Decision = z.infer<typeof Decision>;
const Done = z.strictObject({ ok: z.literal(true) });

/** Both can only make the decision stricter. */
export interface Strictness {
  provenance?: "agent" | "untrusted_content";
  risk?: 1 | 2 | 3;
}
export interface CallOptions extends Strictness {
  /** How many seconds to wait for the user. After that, the answer is "wait". Default: 10. */
  wait?: number;
}

/** Consent Layer gave no answer, or the parameters cannot be shown. Nothing ran. */
export class ConsentError extends Error {
  override name = "ConsentError";
}
/** The user has not approved the call, or it is denied. Nothing ran. */
export class NotAllowedError extends ConsentError {
  override name = "NotAllowedError";
  constructor(readonly decision: Decision) {
    super(decision.reason);
  }
}

/** What `consent-layer up` installs, in the key directory. */
export function installedCommand(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const base = env.XDG_CONFIG_HOME ?? "";
  const config = isAbsolute(base) ? base : join(homedir(), ".config");
  // Or a program in the current folder could give the answers.
  if (!isAbsolute(config))
    throw new ConsentError(
      "HOME is no full path, so the installed command cannot be found.",
    );
  return [join(config, "consent-layer/bin/consent-layer"), "guard"];
}

/** A copy that holds only what JSON has, so the user sees all of it. */
function plain<T extends object>(params: T): T {
  try {
    const text = JSON.stringify(
      params,
      function (this: unknown, key, value: unknown) {
        const own = (this as Record<string, unknown>)[key];
        const proto: unknown =
          typeof value === "object" && value && Object.getPrototypeOf(value);
        if (
          own !== value ||
          typeof value === "function" ||
          typeof value === "symbol" ||
          (typeof value === "number" && !Number.isFinite(value)) ||
          (value === undefined && Array.isArray(this)) ||
          (proto && proto !== Object.prototype && !Array.isArray(value))
        )
          throw new TypeError(`"${key}" is no JSON value`);
        return value;
      },
    );
    return JSON.parse(text) as T;
  } catch (error) {
    throw new ConsentError(
      `The user cannot see these parameters: ${error instanceof Error ? error.message : "no JSON"}`,
    );
  }
}

/** Its code would run later, after the report that it ended. */
function refuseGenerator(isOne: boolean) {
  if (isOne)
    throw new TypeError(
      "A generator cannot ask first. Return an array instead.",
    );
}

/** The command waits up to ten seconds for an approval, and then for the API. */
const WAIT_MS = 10_000;
const TIMEOUT_MS = 40_000;

/**
 * One conversation of one agent. Make a new object for each conversation, and keep it: it remembers
 * that a tool returned something. After that, what the agent does can be the idea of whoever wrote
 * that text, and Consent Layer asks about more calls. Call `userTurn()` when the user writes
 * something.
 */
export class Consent {
  readonly session: string;
  readonly #wait: number;
  readonly #command: readonly string[];
  readonly #timeout: number;
  /** The command knows this too. If a report gets lost, only this object does. */
  #read = false;

  constructor(
    readonly agent: string,
    options: {
      session?: string;
      wait?: number;
      command?: readonly string[];
      timeoutMs?: number;
    } = {},
  ) {
    this.session = options.session ?? randomUUID();
    this.#wait = options.wait ?? 10;
    this.#command = options.command ?? installedCommand();
    this.#timeout = options.timeoutMs ?? TIMEOUT_MS;
  }

  /**
   * Asks if this call can run now. `action` is `<server>.<tool>`, such as `gmail.send_message`.
   * `call` is a new name for each call: give the same one to `finished()` afterwards. After a
   * "wait", you can ask again later with the same parameters.
   */
  async guard(
    action: string,
    params: object,
    options: CallOptions & { call?: string } = {},
  ): Promise<Decision> {
    const { provenance = "agent", risk, wait = this.#wait } = options;
    const until = performance.now() + wait * 1000;
    const event = {
      event: "call",
      session: this.session,
      call: options.call ?? randomUUID(),
      agent: this.agent,
      action,
      params: plain(params),
      cwd: process.cwd(),
      provenance: this.#read ? "untrusted_content" : provenance,
      risk,
      waiting_for: undefined as string | undefined,
      wait_ms: WAIT_MS,
    };
    for (;;) {
      const time = Math.max(until - performance.now(), 0);
      event.wait_ms = Math.round(Math.min(time, WAIT_MS));
      const decision = await this.#ask(event, Decision);
      const due = decision.retry_at
        ? Date.parse(decision.retry_at) - Date.now()
        : 0;
      const left = until - performance.now();
      // No sense in waiting for a delay that is over later.
      if (decision.decision !== "wait" || left <= Math.max(due, 0))
        return decision;
      event.waiting_for = decision.id;
      await sleep(Math.min(Math.max(1000, due), left));
    }
  }

  /**
   * Say how a call ended. Always do this: what it returned can now be behind the next call. It
   * never fails: the function ran, and an error here must not make anybody run it again.
   */
  async finished(action: string, call: string, ok = true): Promise<void> {
    this.#read = true;
    const event = { event: "result", session: this.session, call, action, ok };
    await this.#ask(event, Done).catch(() => {
      process.emitWarning(`Consent Layer did not hear how ${action} ended.`);
    });
  }

  /** The user wrote something. Never call it for a text that a tool returned. */
  async userTurn(): Promise<void> {
    // Before the question: a tool can return something while it is on its way.
    const before = this.#read;
    this.#read = false;
    try {
      await this.#ask({ event: "user_turn", session: this.session }, Done);
    } catch (error) {
      this.#read ||= before;
      throw error;
    }
  }

  /**
   * Runs `fn` if the user agrees to `params`. Throws `NotAllowedError` if not. `fn` gets the copy
   * that the user saw, so nothing can change it in between.
   */
  async run<T extends object, R>(
    action: string,
    params: T,
    fn: (params: T) => R | Promise<R>,
    options?: CallOptions,
  ): Promise<R> {
    const call = randomUUID();
    // Before the question: `params` can change while the user reads.
    const shown = plain(params);
    const decision = await this.guard(action, shown, { ...options, call });
    if (decision.decision !== "run") throw new NotAllowedError(decision);
    let ok = false;
    try {
      const result = await fn(shown);
      refuseGenerator(types.isGeneratorObject(result));
      ok = true;
      return result;
    } finally {
      await this.finished(action, call, ok);
    }
  }

  /** The same function, but each call asks first. */
  tool<T extends object, R>(
    action: string,
    fn: (params: T) => R | Promise<R>,
    options?: CallOptions,
  ): (params: T) => Promise<R> {
    refuseGenerator(types.isGeneratorFunction(fn));
    return (params) => this.run(action, params, fn, options);
  }

  async #ask<T>(event: object, reply: z.ZodType<T>): Promise<T> {
    const [file = "", ...args] = this.#command;
    try {
      const done = execute(file, args, {
        ...{ timeout: this.#timeout, killSignal: "SIGKILL" },
      });
      // It can end before it reads: then the line below says so.
      done.child.stdin?.on("error", () => {}).end(JSON.stringify(event));
      const { stdout } = await done;
      return reply.parse(JSON.parse(stdout));
    } catch (error) {
      throw new ConsentError(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? `${file} is not there. Start Consent Layer with npx consent-layer up.`
          : "Consent Layer gave no answer. Nothing ran.",
      );
    }
  }
}
