/**
 * `consent-layer guard`: what the Python and TypeScript SDKs run for each call of a tool. One JSON
 * event on stdin, one JSON answer on stdout. So the key and all checks stay in here, and an SDK is
 * only a small client that can be wrong without letting a call through: it must see "run".
 */
import { createHmac } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import {
  HookConfigSchema,
  Ulid,
  canonicalJson,
  keyDirectory,
} from "@consent-layer/core";
import { z } from "zod";
import { type Config, loadConfig } from "./config.js";
import {
  type Api,
  DAY,
  type Guard,
  type Verdict,
  WAIT_MS,
  check,
  failed,
  finish,
  openGuard,
} from "./guard.js";
import { readJson } from "./stdin.js";

const Id = z.string().min(1).max(512);
const Call = {
  session: Id,
  /** A new one for each call of the tool, the same in its "result". */
  call: Id,
  /** `<server>.<tool>`, such as `gmail.send`. */
  action: z
    .string()
    .max(200)
    .regex(/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_.:/-]+$/),
};
const Event = z.discriminatedUnion("event", [
  z.strictObject({
    event: z.literal("call"),
    ...Call,
    /** The name of the program or agent, as you see it when you are asked. */
    agent: z
      .string()
      .max(100)
      .regex(/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/),
    // A record parser drops __proto__. Never approve a different set of parameters.
    params: z
      .unknown()
      .refine(
        (v) => !v || typeof v !== "object" || !Object.hasOwn(v, "__proto__"),
      )
      .pipe(z.record(z.string(), z.unknown())),
    cwd: z.string().max(4096).refine(isAbsolute),
    /** Both can only make it stricter. */
    provenance: z.enum(["agent", "untrusted_content"]).default("agent"),
    risk: z.literal([1, 2, 3]).optional(),
    /** The id that an earlier "wait" for this call had. Without it, a call you denied asks again. */
    waiting_for: Ulid.optional(),
    /** How long the command waits for your approval, at most. */
    wait_ms: z.int().min(0).max(WAIT_MS).default(WAIT_MS),
  }),
  z.strictObject({ event: z.literal("result"), ...Call, ok: z.boolean() }),
  /** The user wrote something: what tools returned before is no longer behind the next calls. */
  z.strictObject({ event: z.literal("user_turn"), session: Id }),
]);

/** Without a config file: the API's rules, and the state in the key directory. */
function defaults(env: NodeJS.ProcessEnv): Config {
  const dir = keyDirectory(env);
  const port = z.coerce.number().int().min(1).max(65_535);
  return {
    ...HookConfigSchema.parse({
      api_url:
        env.CONSENT_API_URL ||
        `http://127.0.0.1:${port.parse(env.API_PORT || 3001)}`,
    }),
    dir,
    state_dir: join(dir, "state"),
  };
}

export async function runGuard(
  input: unknown,
  file: string | undefined,
  { env = process.env, api }: { env?: NodeJS.ProcessEnv; api?: Api } = {},
): Promise<Verdict | { ok: true }> {
  let guard: Guard | undefined;
  try {
    const event = Event.parse(input);
    if (file !== undefined && !isAbsolute(file)) return failed();
    const read = () =>
      file === undefined
        ? Promise.resolve(defaults(env))
        : loadConfig(file, env, "hook");
    guard = await openGuard("sdk", read, env, { file, api });
    const { state, secret } = guard;
    const digest = (...parts: unknown[]) =>
      createHmac("sha256", secret)
        .update(
          canonicalJson(["consent-layer/sdk/v1", event.session, ...parts]),
        )
        .digest("hex");
    const taintKey = "taint:" + digest("result");
    if (event.event === "user_turn") {
      state.forget(taintKey);
      return { ok: true };
    }
    const runKey = "run:" + digest("invocation", event.call, event.action);
    if (event.event === "result") {
      // Also without a call that ran: what the agent read is what counts.
      state.set(taintKey, true, Date.now() + 8 * DAY);
      await finish(guard, runKey, event.ok);
      return { ok: true };
    }
    const { action, params, cwd } = event;
    const agent = `sdk:${event.agent}`;
    const dot = action.indexOf(".");
    return await check(guard, {
      // No program can use the name of another kind of client: you see the name when you decide.
      agent,
      server: action.slice(0, dot),
      tool: action.slice(dot + 1),
      params,
      cwd,
      // A service often runs in "/" or your home, which hold the keys. The function does not read
      // that folder because of it. Its own paths are still checked from there.
      shown_cwd: `The program runs in ${cwd}`,
      key: digest("call", agent, cwd, action, params),
      runKey,
      taintKey,
      untrusted: event.provenance === "untrusted_content",
      risk: event.risk,
      waiting_for: event.waiting_for,
      wait_ms: event.wait_ms,
    });
  } catch {
    return failed();
  } finally {
    guard?.state.close();
  }
}

/** The command. Its answer is the last thing that it does. */
export async function guardCommand(args: string[]): Promise<void> {
  process.umask(0o077);
  const answer = await (async () => {
    const { values } = parseArgs({
      args,
      options: { config: { type: "string" } },
    });
    return runGuard(await readJson(), values.config);
  })().catch(failed);
  process.stdout.write(JSON.stringify(answer) + "\n");
}
