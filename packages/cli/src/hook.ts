import { lstatSync, mkdirSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import * as util from "node:util";
import {
  ABORTED_EXIT,
  PromptAborted,
  consentCommand,
  forTerminal,
  keyDirectory,
  maskCredentialText,
  serviceSecretFile,
} from "@consent-layer/core";
import { z } from "zod";
import {
  applyChanges,
  checkUnchanged,
  InstallerError,
  snapshot,
} from "./files.js";
import {
  exists,
  hash,
  json,
  movedFiles,
  preflight,
  privateDirectory,
  stage,
  type Terminal,
  write,
} from "./install.js";

const EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionDenied",
  "UserPromptSubmit",
] as const;

const Handler = z.looseObject({ args: z.array(z.unknown()).optional() });
const Settings = z.looseObject({
  hooks: z
    .record(z.string(), z.array(z.looseObject({ hooks: z.array(Handler) })))
    .optional(),
});
type Settings = z.infer<typeof Settings>;

/** The hook's entry for one event. */
const entry = (event: (typeof EVENTS)[number], args: string[]) => ({
  type: "command",
  command: process.execPath,
  args,
  timeout: 30,
  // Without it, a crash or a timeout of the check would let the call through.
  ...(event === "PreToolUse" ? { onFailure: "block" } : {}),
});

/** The settings with the hook's entry added after the ones there. */
function added(settings: Settings, args: string[]): Settings {
  const hooks = { ...settings.hooks };
  for (const event of EVENTS)
    hooks[event] = [...(hooks[event] ?? []), { hooks: [entry(event, args)] }];
  return { ...settings, hooks };
}

type Handler = z.infer<typeof Handler>;

/** A handler that `added` wrote, not another tool's that only names the file. */
const runs = (handler: Handler, script: string) =>
  handler.args?.[0] === script && handler.args[1] === "--config";

/**
 * Whether every event still has the hook as `hook install` writes it now, for every tool: started
 * with this node, blocking when a check fails, and with nothing added. Its `--env` values are not
 * compared: they say where the keys were when it was installed.
 */
const complete = (settings: Settings, script: string, config: string) =>
  exists(script) &&
  EVENTS.every((event) =>
    settings.hooks?.[event]?.some(
      (group) =>
        !group.matcher &&
        group.hooks.some((h) =>
          util.isDeepStrictEqual(
            { ...h, args: h.args?.slice(0, 3) },
            entry(event, [script, "--config", config]),
          ),
        ),
    ),
  );

/** The settings without the handlers that run `script`, and without what only held them. */
function removed(settings: Settings, script: string): Settings {
  const hooks = Object.entries(settings.hooks ?? {}).flatMap(
    ([event, groups]) => {
      const kept = groups.flatMap((group) => {
        const others = group.hooks.filter((h) => !runs(h, script));
        if (others.length === group.hooks.length) return [group];
        return others.length ? [{ ...group, hooks: others }] : [];
      });
      return kept.length || !groups.length ? [[event, kept] as const] : [];
    },
  );
  const next: Settings = { ...settings, hooks: Object.fromEntries(hooks) };
  if (!hooks.length) delete next.hooks;
  return next;
}

/** JSON with the file's own indentation and last line break. */
function rendering(text: string) {
  const indent = /^\s*\{\r?\n([ \t]+)/.exec(text)?.[1] ?? "  ";
  const end = /\n$/.test(text) ? "\n" : "";
  return (value: unknown) => JSON.stringify(value, null, indent) + end;
}

/** JSON without the spaces between its values. */
const compact = (text: string) =>
  text.replace(
    /("(?:[^"\\]|\\.)*")|\s+/g,
    (_, string?: string) => string ?? "",
  );

/** `hook install` and `hook uninstall`: Claude Code's hook in your own settings file. */
export async function runHook(args: string[], io: Terminal): Promise<number> {
  const print = (line: string) =>
    io.print(forTerminal(maskCredentialText(line), 8192));
  const [word, ...extra] = args;
  if ((word !== "install" && word !== "uninstall") || extra.length) {
    print(
      `Use ${consentCommand("hook install")} or ${consentCommand("hook uninstall")}.`,
    );
    return 2;
  }
  if (!io.interactive) {
    print("Run this command in an interactive terminal.");
    return 1;
  }
  try {
    return await change(word, io, print);
  } catch (error) {
    if (error instanceof PromptAborted) {
      print("Stopped. No files changed.");
      return ABORTED_EXIT;
    }
    print(
      error instanceof InstallerError
        ? error.message
        : "Cannot finish. Check the permissions, the package files and the backup before you retry.",
    );
    return 1;
  }
}

async function change(
  word: "install" | "uninstall",
  io: Terminal,
  print: (line: string) => void,
): Promise<number> {
  const { env, home } = io;
  const keys = keyDirectory(env, home);
  const root = join(keys, "clients");
  if (exists(keys)) privateDirectory(keys);
  if (exists(root)) privateDirectory(root);
  const path = join(
    env.CLAUDE_CONFIG_DIR
      ? resolve(env.CLAUDE_CONFIG_DIR)
      : join(home, ".claude"),
    "settings.json",
  );
  const dir = join(root, hash(path));
  const script = join(dir, "dist", "claude-code.mjs");
  const config = join(dir, "consent.config.json");
  if (exists(dirname(path)) && lstatSync(dirname(path)).isSymbolicLink())
    throw new InstallerError(
      `Use a real directory for ${dirname(path)}. Remove the link first.`,
    );
  const missing = !exists(path);
  const empty = Buffer.from("{}\n");
  const before = missing ? undefined : snapshot(path);
  const bytes = before?.bytes ?? empty;
  let settings: Settings;
  try {
    // Checked, then used as it was read: zod would reorder its keys.
    settings = json(bytes) as Settings;
    Settings.parse(settings);
  } catch {
    throw new InstallerError(
      `Cannot read the hooks in ${path}. Check its JSON. No files changed.`,
    );
  }
  const handlers = Object.entries(settings.hooks ?? {}).flatMap(
    ([event, groups]) =>
      groups.flatMap((group) => group.hooks.map((h) => ({ event, h }))),
  );
  const ours = handlers.some(({ h }) => runs(h, script));
  // The docs' manual entry, or one from another key directory: two would check every call twice.
  const other = handlers.find(
    ({ h }) =>
      !runs(h, script) && /\bclaude-code\.m?js\b/.test(JSON.stringify(h)),
  );
  if (other && !(word === "uninstall" && ours))
    throw new InstallerError(
      `${path} has an entry under ${other.event} that names claude-code.js. It may be a Consent Layer hook that this command did not add. Remove that entry yourself, then run this again.`,
    );
  if (word === "install" && ours) {
    if (complete(settings, script, config)) {
      print(`The hook is already in ${path}.`);
      return 0;
    }
    print(
      `The hook in ${path} is incomplete or was changed, so some calls may not be checked. Run ${consentCommand("hook uninstall")}, then ${consentCommand("hook install")}.`,
    );
    return 1;
  }
  if (word === "uninstall" && !ours) {
    print(`No Consent Layer hook in ${path}.`);
    return 0;
  }
  const runtime = word === "install" ? await preflight(io) : undefined;
  const text = new TextDecoder().decode(bytes);
  const render = rendering(text);
  const next = render(
    runtime
      ? added(settings, [
          script,
          "--config",
          config,
          // Where the keys are now: a project's environment cannot point the hook elsewhere.
          ...Object.entries({
            XDG_CONFIG_HOME: dirname(keys),
            ...movedFiles(env),
            // The hook protects the folder of the settings it is in.
            ...(env.CLAUDE_CONFIG_DIR && {
              CLAUDE_CONFIG_DIR: dirname(path),
            }),
            CONSENT_SERVICE_SECRET_FILE: serviceSecretFile(env, home),
          }).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
        ])
      : removed(settings, script),
  );
  const now = render(settings);
  print(`${missing ? "Create" : "Change"} ${path}:`);
  // Without the commas: a line that only gets one is no change, and may hold a secret.
  const lines = (text: string) =>
    text.split("\n").map((line) => line.replace(/,$/, ""));
  for (const [op, line] of util.diff(lines(now), lines(next)))
    if (op) print(`${op < 0 ? "+" : "-"} ${line}`);
  if (now !== text)
    print(
      compact(text) === JSON.stringify(settings)
        ? "The file is also written again with standard JSON spacing. No other value changes."
        : "The file is also written again as standard JSON. That changes how some values are written (numbers such as 1.0, or escapes such as \\u0041). Of a key that is there twice, only the last one stays.",
    );
  if (runtime && settings.disableAllHooks === true)
    print(
      "disableAllHooks is true in this file, so Claude Code runs no hook, and Consent Layer checks nothing. Remove it when you want the checks.",
    );
  if (runtime) {
    print(`Backup  ${join(dir, "original")}`);
    print("The hook starts with a copy of the active API rules.");
    if (settings.hooks?.PreToolUse?.length)
      print(
        "You have other PreToolUse hooks. Check that none of them changes a tool's input: Consent Layer would not see the change.",
      );
  } else
    print(
      "Claude Code's own tools then run without Consent Layer. The backup stays in the key directory.",
    );
  if ((await io.ask(forTerminal(`Type ${word} to continue. `))) !== word) {
    print("Cancelled. No files changed.");
    return 1;
  }
  if (before) checkUnchanged(before);
  else {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    write(path, empty);
  }
  const file = before ?? snapshot(path);
  const edit = { before: file, after: Buffer.from(next), mode: file.mode };
  if (runtime)
    stage(
      {
        root,
        keys,
        changes: [
          {
            ...edit,
            servers: [],
            credentials: new Map(),
            dir,
            saved: exists(dir),
          },
        ],
      },
      io.assets,
      runtime.settings,
      "claude-code.mjs",
    );
  applyChanges([edit]);
  if (!runtime) {
    // Changed by hand, or another tool's: not ours to remove, and it may still run the script.
    const left = Object.entries(removed(settings, script).hooks ?? {}).find(
      ([, groups]) =>
        JSON.stringify(groups).includes(JSON.stringify(script).slice(1, -1)),
    );
    if (left) {
      print(
        `Removed the entries that hook install wrote. An entry under ${left[0]} still names ${script}. If it runs the Consent Layer hook, remove it yourself. Then start a new Claude Code session.`,
      );
      return 1;
    }
    // Without its files too: the entry must go even if they are lost.
    if (exists(dir)) renameSync(dir, `${dir}.removed-${randomUUID()}`);
    print("Removed the hook. Start a new Claude Code session.");
    return 0;
  }
  print("Start a new Claude Code session, then check the entries in /hooks.");
  print(
    `After its first call, review the hook's gateway and rules: ${consentCommand("gateways")}, ${consentCommand("revisions")}, or Rules on your paired phone.`,
  );
  return 0;
}
