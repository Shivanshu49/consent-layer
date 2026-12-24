import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { hostCommand } from "./container.js";
import { keyDirectory } from "./secrets.js";

/** Defined only in the npm package (packages/cli/build.ts). */
declare const CONSENT_LAYER_PACKAGE: true | undefined;
/** This code runs from the npm package's one file, not from a checkout. */
export const inPackage = typeof CONSENT_LAYER_PACKAGE !== "undefined";

/**
 * Where the npm package's command is installed. The key directory is a protected path, so rule 1b
 * keeps agents from changing it and rule 1c from running it.
 */
export const installedCommand = (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string => join(keyDirectory(env, home), "bin", "consent-layer");

/** `path` as you can paste it into a shell: `~/...` in your home directory, quoted if it must be. */
export function shellPath(path: string, home: string): string {
  if (!/^[\w@%+=:,./-]+$/.test(path))
    return `'${path.replaceAll("'", "'\\''")}'`;
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/**
 * How you run a Consent Layer command here, for every message that names one:
 * `pnpm consent:approve <id>` in a checkout (`up` and `down` are `pnpm infra:up` and `infra:down`),
 * `~/.config/consent-layer/bin/consent-layer approve <id>` from the npm package and our images.
 */
export function consentCommand(
  command: string,
  {
    packaged = inPackage,
    env = process.env,
    home = homedir(),
  }: { packaged?: boolean; env?: NodeJS.ProcessEnv; home?: string } = {},
): string {
  if (env.CONSENT_CONTAINER === "1") return `${hostCommand(env)} ${command}`;
  if (packaged)
    return `${shellPath(installedCommand(env, home), home)} ${command}`;
  return `pnpm ${/^(?:up|down)\b/.test(command) ? "infra" : "consent"}:${command}`;
}

/** The project whose `.env` the commands read: none in the npm package, which never reads one. */
export const projectDirectory = (): string | undefined =>
  inPackage ? undefined : process.cwd();

/**
 * Whether node was started with the module at `url` (its import.meta.url). Never in the npm
 * package: there one file holds every command, and its own entry picks which one runs.
 */
export const isEntry = (url: string): boolean =>
  !inPackage &&
  process.argv[1] !== undefined &&
  url === pathToFileURL(process.argv[1]).href;
