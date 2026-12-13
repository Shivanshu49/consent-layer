import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { POLICY_SAVE_FILE } from "@consent-layer/core";

/** Only these messages are suitable for the terminal. Parser and filesystem errors can quote secrets. */
export class InstallerError extends Error {}

export function snapshot(path: string) {
  const info = lstatSync(path);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw new InstallerError(
      "Use regular files that you own. Remove links from the client settings.",
    );
  return {
    path,
    dev: info.dev,
    ino: info.ino,
    mode: info.mode & 0o777,
    bytes: readFileSync(path),
  };
}
type Snapshot = ReturnType<typeof snapshot>;

export function checkUnchanged(before: Snapshot) {
  const now = snapshot(before.path);
  if (
    now.dev !== before.dev ||
    now.ino !== before.ino ||
    now.mode !== before.mode ||
    !now.bytes.equals(before.bytes)
  )
    throw new InstallerError(
      "The settings changed during review. Start again.",
    );
}

type Change = { before: Snapshot; after: Buffer; mode: number };

/** One exclusive file per client directory. Rule 1b already protects this temporary name. */
function replace({ before, after, mode }: Change) {
  const temp = join(dirname(before.path), POLICY_SAVE_FILE);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, after);
      fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    checkUnchanged(before);
    renameSync(temp, before.path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

export function applyChanges(changes: Change[]) {
  const applied: Change[] = [];
  try {
    for (const change of changes) {
      replace(change);
      applied.push(change);
    }
  } catch (error) {
    let failed = false;
    for (const { before, after } of applied.reverse()) {
      try {
        const now = snapshot(before.path);
        if (!now.bytes.equals(after)) failed = true;
        else replace({ before: now, after: before.bytes, mode: before.mode });
      } catch {
        failed = true;
      }
    }
    if (failed)
      throw new InstallerError(
        "Some files changed during recovery. Compare each client file with its private backup.",
      );
    throw error;
  }
}
