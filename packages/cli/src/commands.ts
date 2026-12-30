import {
  approver,
  doctor,
  enroll,
  passkeys,
  phone,
  setup,
} from "@consent-layer/api/cli";
import { consentCommand, forTerminal } from "@consent-layer/core";
import { guardCommand } from "@consent-layer/gateway";
import { runHook } from "./hook.js";
import { runInstaller, type Terminal } from "./install.js";
import { isInstalled } from "./installed.js";
import { isPassword } from "./rotate.js";
import { applySettings } from "./settings.js";
import { deleteData } from "./delete-data.js";
import { down, status } from "./down.js";
import type { Stack } from "./stack.js";
import { up } from "./up.js";

type Command = (args: string[], io: Terminal, stack?: Stack) => unknown;
/** Each reads or writes a key file, or points to one: from the installed path only. */
const INSTALLED_ONLY = new Map<string, Command>([
  ...[
    "approve",
    "deny",
    "cancel",
    "kill-switch",
    "revisions",
    "gateways",
    "tools",
    "trust",
    "team",
    "audit",
    "export",
    "report",
    "erase",
  ].map((name): [string, Command] => [
    name,
    (args) => approver([name, ...args]),
  ]),
  ["enroll", enroll],
  ["passkeys", passkeys],
  ["setup", rotateOrSetup],
  ["doctor", doctor],
  ["phone", phone],
  ["hook", runHook],
  // For the SDKs, not for people: JSON in, JSON out.
  ["guard", guardCommand],
  ["down", (args, io, stack) => down(args, io, { stack, installed: true })],
  [
    "delete-data",
    (args, io, stack) => deleteData(args, io, { stack, installed: true }),
  ],
  ["status", (args, io, stack) => status(args, io, { stack, installed: true })],
]);
/**
 * Postgres and Redis have to get a new password too, so `up` does that, with all its checks. The
 * containers take any other new file at the next `up`.
 */
async function rotateOrSetup(args: string[], io: Terminal, stack?: Stack) {
  const [option, name] = args;
  if (option === "--rotate" && args.length === 2 && isPassword(name))
    return up([], io, { stack, installed: true, rotate: name });
  await setup(args);
  if (args[0] === "--rotate" && !process.exitCode)
    io.print(
      `For the containers to use it, run ${forTerminal(consentCommand("up"), 500)}`,
    );
  return undefined;
}
/** Every command, for the test that compares the docs with it. */
export const COMMANDS = ["up", "init", "uninstall", ...INSTALLED_ONLY.keys()];
/** These must work with a settings.json that is not valid: they stop, restore or report. */
const WITHOUT_SETTINGS = ["down", "uninstall", "doctor"];

/**
 * Runs the npm package's command `argv`, whose own file is `file`, started as `typed`. The exit
 * code, or undefined when the command has set process.exitCode itself.
 */
export async function runCommand(
  argv: string[],
  file: string,
  io: Terminal,
  platform: NodeJS.Platform = process.platform,
  typed: string | undefined = process.argv[1],
  stack?: Stack,
): Promise<number | undefined> {
  const [name = "", ...args] = argv;
  const command = INSTALLED_ONLY.get(name);
  if (command || ["init", "uninstall", "up"].includes(name))
    try {
      applySettings(io.env, io.home);
    } catch (error) {
      io.print(forTerminal((error as Error).message, 600));
      if (!WITHOUT_SETTINGS.includes(name)) return 1;
    }
  if (name === "init" || name === "uninstall") return runInstaller(argv, io);
  if (!command && name !== "up") {
    for (const line of [
      "Usage:",
      "  npx consent-layer up           start Consent Layer on this machine",
      "  npx consent-layer init         put the gateway in front of your MCP servers",
      "  npx consent-layer uninstall    restore the original MCP settings",
      `  ${consentCommand("<command>")}`,
      `    ${[...INSTALLED_ONLY.keys()].join(", ")}`,
    ])
      io.print(forTerminal(line, 500));
    return 2;
  }
  if (platform === "win32") {
    io.print(`${name} is not supported on Windows yet. No files changed.`);
    return 1;
  }
  const installed = isInstalled(file, typed, io.env, io.home);
  // The one command with keys that npx may run: it puts the others at their installed path.
  if (!command) return up(args, io, { stack, installed });
  if (!installed) {
    io.print(`Not run. ${name} runs from its installed path only:`);
    io.print(`  ${forTerminal(consentCommand(name), 500)}`);
    io.print(
      "Type that path, not a link to it. If you did, the file there is a link or has a second name (a hard link): install it again.",
    );
    return 1;
  }
  try {
    const code = await command(args, io, stack);
    return typeof code === "number" ? code : undefined;
  } catch (error) {
    io.print(
      forTerminal(error instanceof Error ? error.message : "Failed", 500),
    );
    return 1;
  }
}
