import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { installedCommand, keyDirectory } from "@consent-layer/core";

/**
 * Whether `file` (this program's own file) is the installed command, and `typed` (process.argv[1])
 * is its path too, not a link to it: rule 1c knows the path, not a shortcut like `cl`. It guides
 * you, it is no barrier: a changed copy would not ask. Rule 1c denies agents the installed path,
 * and only asks about other ways to run the package, so approvals run from the installed one only.
 */
export function isInstalled(
  file: string,
  typed: string | undefined,
  env: NodeJS.ProcessEnv,
  home: string,
): boolean {
  try {
    const real = realpathSync.native(file);
    const fixed = installedCommand(env, home);
    return (
      // The directories above it may be links (dotfiles); the file and its folder may not.
      real ===
        join(
          realpathSync.native(keyDirectory(env, home)),
          "bin",
          "consent-layer",
        ) &&
      typed !== undefined &&
      [fixed, real].includes(resolve(typed)) &&
      // A second name for the same file: whoever can write that one changes the installed command.
      lstatSync(fixed).nlink === 1
    );
  } catch {
    return false;
  }
}
