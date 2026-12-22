import { dirname, join, relative } from "node:path";
import { z } from "zod";
import { readBounded } from "./read-bounded.js";

/** How many folders above a file a package.json is looked for in. */
const MAX_PARENTS = 32;
/** How many folders one call may look in. Past it, the answer is "could not read". */
export const MAX_LOOKUPS = 2000;

/** What one call has read: a folder's package name, undefined for none, null if unreadable. */
export type PackageNames = Map<string, string | null | undefined>;

const Package = z.looseObject({ name: z.string().optional() });
const OURS = /^(?:@consent-layer\/|consent-layer$)/i;
/** Where our code is under a package.json of ours: a package's folder or `dist`, or a checkout's. */
const OWN_PLACE =
  /^(?:$|(?:(?:packages|apps)[\\/][^\\/]+[\\/])?dist(?:[\\/]|$))/i;
/** The file is not there, or its folder is not one: there is no package.json to read. */
const ABSENT = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG"]);

function readName(file: string): string | null | undefined {
  try {
    // Without its byte order mark, as npm reads it.
    return Package.parse(JSON.parse(readBounded(file).replace(/^\ufeff/, "")))
      .name;
  } catch (err) {
    return ABSENT.has((err as NodeJS.ErrnoException).code ?? "")
      ? undefined
      : null;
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
 * named `@consent-layer/...` or `consent-layer` (npm's), something in its `dist`, or in
 * `packages/<x>/dist` or `apps/<x>/dist` of a checkout. A nearer package.json with another name
 * does not hide it: a command could have put it there. null: none was found within MAX_PARENTS
 * folders, or one could not be read that is nearer than any with a name, or that would decide.
 */
export function isOwnCode(path: string, names: PackageNames): boolean | null {
  let unread = false;
  let named = false;
  let folder = path;
  for (let i = 0; i <= MAX_PARENTS; i++) {
    const name = packageName(folder, names);
    const inPlace = OWN_PLACE.test(relative(folder, path));
    if (typeof name === "string") {
      if (inPlace && OURS.test(name)) return true;
      named = true;
    } else if (name === null && (!named || inPlace)) unread = true;
    const parent = dirname(folder);
    if (parent === folder) return unread ? null : false;
    folder = parent;
  }
  return unread || !named ? null : false;
}
