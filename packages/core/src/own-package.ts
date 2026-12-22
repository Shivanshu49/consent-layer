import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { z } from "zod";

/** The largest package.json read, and how many folders above a file one is looked for in. */
const MAX_BYTES = 1024 * 1024;
const MAX_PARENTS = 32;
/** How many folders one call may look in. Past it, the answer is "could not read". */
export const MAX_LOOKUPS = 2000;

/** What one call has read: a folder's package name, undefined for none, null if unreadable. */
export type PackageNames = Map<string, string | null | undefined>;

const Package = z.looseObject({ name: z.string().optional() });
const OURS = /^(?:@consent-layer\/|consent-layer$)/i;
/** The file is not there, or its folder is not one: there is no package.json to read. */
const ABSENT = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG"]);

function readName(file: string): string | null | undefined {
  let fd: number | undefined;
  try {
    // Not blocking: opening a named pipe would otherwise wait for a writer, past any time limit.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    return Package.parse(JSON.parse(readFileSync(fd, "utf8"))).name;
  } catch (err) {
    return ABSENT.has((err as NodeJS.ErrnoException).code ?? "")
      ? undefined
      : null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The name in a folder's package.json: undefined if there is none, null if it can't be read. */
export function packageName(
  folder: string,
  names: PackageNames,
): string | null | undefined {
  if (names.has(folder)) return names.get(folder);
  if (names.size >= MAX_LOOKUPS) return null;
  const name = readName(join(folder, "package.json"));
  names.set(folder, name);
  return name;
}

/**
 * Whether a path is Consent Layer's own code, wherever it is installed: the folder of a package
 * named `@consent-layer/...` or `consent-layer` (npm's), or something in its `dist`. The nearest
 * package.json with a name decides (`dist/cjs/package.json` often has none). null: one of them
 * could not be read, or none was found within MAX_PARENTS folders.
 */
export function isOwnCode(path: string, names: PackageNames): boolean | null {
  let unread = false;
  let folder = path;
  for (let i = 0; i <= MAX_PARENTS; i++) {
    const name = packageName(folder, names);
    if (name === null) unread = true;
    else if (name !== undefined) {
      const inside = /^(?:dist(?:[\\/]|$)|$)/i.test(relative(folder, path));
      return (OURS.test(name) && inside) || (unread ? null : false);
    }
    const parent = dirname(folder);
    if (parent === folder) return unread ? null : false;
    folder = parent;
  }
  return null;
}
