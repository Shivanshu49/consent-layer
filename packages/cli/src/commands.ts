import {
  approver,
  doctor,
  enroll,
  passkeys,
  phone,
  setup,
} from "@consent-layer/api/cli";
import { consentCommand, forTerminal } from "@consent-layer/core";
import { runHook } from "./hook.js";
import { runInstaller, type Terminal } from "./install.js";
import { isInstalled } from "./installed.js";

type Command = (args: string[], io: Terminal) => unknown;
/** Each reads or writes a key file, or points to one: from the installed path only. */
const INSTALLED_ONLY = new Map<string, Command>([
  ...[
    "approve",
    "deny",
    "cancel",
    "kill-switch",
    "revisions",
    "gateways",
    "audit",
  ].map((name): [string, Command] => [
    name,
    (args) => approver([name, ...args]),
  ]),
  ["enroll", enroll],
  ["passkeys", passkeys],
  ["setup", setup],
  ["doctor", doctor],
  ["phone", phone],
  ["hook", runHook],
]);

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
): Promise<number | undefined> {
  const [name = "", ...args] = argv;
  if (name === "init" || name === "uninstall") return runInstaller(argv, io);
  const command = INSTALLED_ONLY.get(name);
  if (!command) {
    for (const line of [
      "Usage:",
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
  if (!isInstalled(file, typed, io.env, io.home)) {
    io.print(`Not run. ${name} runs from its installed path only:`);
    io.print(`  ${forTerminal(consentCommand(name), 500)}`);
    io.print(
      "Type that path, not a link to it. If you did, the file there is a link or has a second name (a hard link): install it again.",
    );
    return 1;
  }
  try {
    const code = await command(args, io);
    return typeof code === "number" ? code : undefined;
  } catch (error) {
    io.print(
      forTerminal(error instanceof Error ? error.message : "Failed", 500),
    );
    return 1;
  }
}
