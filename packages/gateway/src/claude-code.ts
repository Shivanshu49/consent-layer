#!/usr/bin/env node
import { createHmac } from "node:crypto";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { canonicalJson } from "@consent-layer/core";
import { z } from "zod";
import { loadConfig } from "./config.js";
import {
  type Api,
  DAY,
  type Guard,
  type Verdict,
  check,
  failed,
  finish,
  openGuard,
} from "./guard.js";
import { readJson } from "./stdin.js";

const Id = z.string().min(1).max(512);
const Common = z.object({ session_id: Id, agent_id: Id.optional() });
const Tool = Common.extend({
  hook_event_name: z.enum([
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PermissionDenied",
  ]),
  cwd: z.string().max(4096).refine(isAbsolute),
  tool_name: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[a-zA-Z0-9_.:-]+$/),
  tool_use_id: Id,
  // A record parser drops __proto__. Never approve a different set of parameters.
  tool_input: z
    .unknown()
    .refine(
      (v) => !v || typeof v !== "object" || !Object.hasOwn(v, "__proto__"),
    )
    .pipe(z.record(z.string(), z.unknown())),
  mcp_server: z.object({ name: Id, source: Id }).optional(),
});
const Event = z.discriminatedUnion("hook_event_name", [
  Common.extend({
    hook_event_name: z.literal("UserPromptSubmit"),
    prompt: z.string().default("<unknown>"),
  }),
  Tool,
]);
type ToolEvent = z.infer<typeof Tool>;
/** Claude Code knows no "wait": it blocks the call, and the reason says when to try again. */
const answer = (verdict: Verdict) =>
  verdict.decision === "run"
    ? {}
    : {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: verdict.reason,
        },
      };
const block = () => answer(failed());

function viaGateway(event: ToolEvent) {
  // Older clients supply only the name. Never exempt a known project or plugin override.
  const server = event.mcp_server;
  return (
    /^mcp__consent-layer__.+/.test(event.tool_name) &&
    (!server ||
      (server.name === "consent-layer" &&
        ["user", "local", "managed"].includes(server.source)))
  );
}

/** A successful check leaves Claude Code's own permission rules in force. */
export async function runHook(
  input: unknown,
  file: string,
  { env = process.env, api }: { env?: NodeJS.ProcessEnv; api?: Api } = {},
) {
  let guard: Guard | undefined;
  try {
    const event = Event.parse(input);
    if (event.hook_event_name === "PreToolUse" && viaGateway(event)) return {};
    if (!isAbsolute(file)) return block();
    const read = () => loadConfig(file, env, "hook");
    guard = await openGuard("claude-code", read, env, { file, api });
    const { state, secret } = guard;
    const digest = (...parts: unknown[]) =>
      createHmac("sha256", secret)
        .update(
          canonicalJson([
            "consent-layer/claude-code/v1",
            event.session_id,
            ...parts,
          ]),
        )
        .digest("hex");
    const taintKey = "taint:" + digest("result");
    const scheduledKey = "scheduled:" + digest("prompts");
    if (event.hook_event_name === "UserPromptSubmit") {
      // Claude Code also sends prompts that you did not write. What a subagent found, or a message
      // of another session, comes in a tag. A prompt that the model planned looks like yours.
      if (/^\s*</.test(event.prompt) || state.get(scheduledKey, z.boolean()))
        state.set(taintKey, true, Date.now() + 8 * DAY);
      else state.forget(taintKey);
      return {};
    }
    const runKey =
      "run:" +
      digest(
        "invocation",
        event.agent_id ?? null,
        event.tool_use_id,
        event.tool_name,
      );
    if (event.hook_event_name !== "PreToolUse") {
      if (event.hook_event_name !== "PermissionDenied")
        state.set(taintKey, true, Date.now() + 8 * DAY);
      if (!viaGateway(event))
        await finish(guard, runKey, event.hook_event_name === "PostToolUse");
      return {};
    }
    if (/^(CronCreate|ScheduleWakeup)$/.test(event.tool_name))
      state.set(scheduledKey, true, Date.now() + 8 * DAY);
    const mcp = /^mcp__(.+?)__(.+)$/.exec(event.tool_name);
    if (event.tool_name.startsWith("mcp__") && !mcp)
      throw new Error("Invalid MCP tool");
    return answer(
      await check(guard, {
        agent: "claude-code",
        server: mcp?.[1] ?? "claude",
        tool: mcp?.[2] ?? event.tool_name,
        params: event.tool_input,
        cwd: event.cwd,
        key: digest(
          "call",
          event.agent_id ?? null,
          event.cwd,
          event.tool_name,
          event.mcp_server ?? null,
          event.tool_input,
        ),
        runKey,
        taintKey,
      }),
    );
  } catch {
    return block();
  } finally {
    guard?.state.close();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      // Where the keys were when the hook was installed: Claude Code's own settings cannot say.
      env: { type: "string", multiple: true },
    },
  });
  if (!values.config) return block();
  for (const pair of values.env ?? []) {
    const [, name, value] = /^([A-Z_]+)=(.*)$/s.exec(pair) ?? [];
    if (!name) return block();
    process.env[name] = value;
  }
  return runHook(await readJson(), values.config);
}

if (
  import.meta.main ??
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
) {
  process.umask(0o077);
  process.stdout.write(JSON.stringify(await main().catch(block)) + "\n");
}
