import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { tokenize } from "./manifest.js";
import { isContentKey } from "./redact.js";

/**
 * What no agent may read or change through a tool, whatever the policies say: `.env*` and
 * `consent.config.json` by name anywhere, plus specific files and directories (the gateway's
 * state directory, the approver secret file, the config file itself).
 */
export const ProtectedPathsSchema = z.strictObject({
  /** Where relative paths resolve: the upstream servers' working directory. */
  base_dir: z.string().min(1).max(4096),
  /** For `~`. */
  home_dir: z.string().min(1).max(4096),
  paths: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(4096),
        /** Shown in the reason, e.g. "the approver secret file". */
        label: z.string().min(1).max(100),
      }),
    )
    .max(50),
  /**
   * The Consent Layer CLIs' entry files, where they are installed (rule 1c, not 1b: reading them
   * is fine, running them through a tool is not).
   */
  cli_files: z.array(z.string().min(1).max(4096)).max(20).optional(),
});
export type ProtectedPaths = z.infer<typeof ProtectedPathsSchema>;

export interface ProtectedPathHit {
  param: string;
  what: string;
  /**
   * Why it could not check every path (more values or deeper nesting than it reads, a path over
   * MAX_PATH_BYTES, a check that took too long): the call does not run (fail closed).
   */
  unchecked?: string;
  /** A write with an unchecked path: asked about (`needs_review`), not denied. */
  review?: true;
}

/** Param names that carry file paths (whole tokens of the name). */
const PATH_WORDS = new Set([
  "path",
  "paths",
  "file",
  "files",
  "filename",
  "filenames",
  "filepath",
  "filepaths",
  "dir",
  "dirs",
  "directory",
  "directories",
  "folder",
  "folders",
  "cwd",
  "root",
  "source",
  "sources",
  "src",
  "destination",
  "destinations",
  "dest",
  "dst",
  "target",
  "targets",
  "location",
]);
const MAX_DEPTH = 32;
const MAX_VALUES = 1000;
/** A longer path-like value is never resolved: a read with one is denied, a write asked about. */
export const MAX_PATH_BYTES = 4096;
/** File names no other project is likely to use: a bare one names the protected file. */
export const DISTINCTIVE_NAMES = new Set([
  "approver.key",
  "audit-checkpoints.log",
]);
const MAX_LINK_HOPS = 40;
const INVISIBLE = /[\u00AD\u200B-\u200F\u2060-\u2064\uFEFF]/g;

/** A param name that carries file paths (`path`, `files`, `target_dir`, ...). */
export const isPathName = (name: string) =>
  tokenize(name).some((t) => PATH_WORDS.has(t));

const holds = (value: unknown) =>
  typeof value === "string" ||
  (Array.isArray(value)
    ? value.length > 0
    : !!value && typeof value === "object" && Object.keys(value).length > 0);

/**
 * A value that is a path whatever its param is called (`uri`, `url`, `name`): it starts like one
 * (`/`, `~/`, `./`, `../`, `file:`, `C:\`) or its last part is `.env*`, `consent.config.json`
 * or the name of a protected file. A URL of another scheme (`https:`) is not a path.
 */
function looksLikePath(value: string, names: ReadonlySet<string>): boolean {
  const v = value.replace(INVISIBLE, "").trim();
  if (/^file:/i.test(v)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return false;
  if (/^(?:\/|~(?:[/\\]|$)|\.{1,2}[/\\]|[a-z]:[/\\])/i.test(v)) return true;
  const name = basename(v.replace(/\\/g, "/")).normalize("NFKC").toLowerCase();
  return (
    name.startsWith(".env") || name === "consent.config.json" || names.has(name)
  );
}

/**
 * String values of path-like params at any depth (`{ files: [{ path }] }`), and every other
 * string that looks like a path, as `param` -> value. `capped` names the param where it stopped:
 * more than MAX_VALUES paths or nesting deeper than MAX_DEPTH (the caller fails closed).
 */
function pathValues(
  params: unknown,
  names: ReadonlySet<string>,
): { values: { param: string; value: string }[]; capped?: string } {
  const values: { param: string; value: string }[] = [];
  let capped: string | undefined;
  const walk = (
    value: unknown,
    depth: number,
    param: string | undefined,
    top: string,
  ) => {
    if (capped !== undefined) return;
    if (depth > MAX_DEPTH) {
      if (holds(value)) capped = param ?? top;
      return;
    }
    if (typeof value === "string") {
      if (param === undefined && !looksLikePath(value, names)) return;
      if (values.length >= MAX_VALUES) capped = param ?? top;
      else values.push({ param: param ?? top, value });
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1, param, top);
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value))
        // Written content is data, not a path (rule 1c looks at it).
        if (!isContentKey(key))
          walk(item, depth + 1, isPathName(key) ? key : param, top);
    }
  };
  if (holds(params) && typeof params === "object" && !Array.isArray(params)) {
    for (const [key, item] of Object.entries(params as object))
      if (!isContentKey(key))
        walk(item, 1, isPathName(key) ? key : undefined, key);
  } else walk(params, 0, undefined, "(params)");
  return { values, ...(capped !== undefined ? { capped } : {}) };
}

/** Comparison form: one Unicode form, no invisible characters, `/` separators, lowercase. */
function fold(path: string): string {
  return (
    path
      .normalize("NFKC")
      .replace(INVISIBLE, "")
      .replace(/\\/g, "/")
      .toLowerCase()
      .split("/")
      // Windows drops trailing dots and spaces: `.env. ` is `.env`.
      .map((segment) =>
        /^\.+$/.test(segment) ? segment : segment.replace(/[. ]+$/, ""),
      )
      .join("/")
  );
}

/** Whether a path resolves (links followed), without throwing for a missing one. */
function exists(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false; // a loop, a file used as a directory, no permission
  }
}

function realOr(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path; // gone since exists() looked
  }
}

/**
 * Follows symlinks like the OS would, including through missing files and dangling links (a
 * write through `notes -> .env` creates `.env`). The deepest part that exists is found by
 * bisection (a path exists only if its parent does), so a long path costs a few lookups, not one
 * per segment; MAX_LINK_HOPS counts links followed.
 */
function followLinks(path: string, hops = 0): string {
  // Missing, a loop, or a dangling link: resolve the deepest part that exists, then the rest.
  if (exists(path)) return realOr(path);
  const parts = path.split(sep);
  const prefix = (k: number) =>
    k === 1 ? `${parts[0]}${sep}` : parts.slice(0, k).join(sep);
  // The first `lo` parts exist (the root does); the first `hi` do not.
  let lo = 1;
  let hi = parts.length;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (exists(prefix(mid))) lo = mid;
    else hi = mid;
  }
  const real = realOr(prefix(lo));
  const here = join(real, parts[lo]!);
  const rest = parts.slice(lo + 1);
  if (hops < MAX_LINK_HOPS) {
    try {
      if (lstatSync(here, { throwIfNoEntry: false })?.isSymbolicLink())
        return followLinks(
          resolve(real, readlinkSync(here), ...rest),
          hops + 1,
        );
    } catch {
      // does not exist (yet)
    }
  }
  return join(here, ...rest);
}

/** Every absolute form a value may reach: as written, `~`/`file:` expanded, `\` as `/`, links followed. */
function candidates(value: string, spec: ProtectedPaths): string[] {
  const raw = value.replace(INVISIBLE, "");
  const forms = new Set([raw, raw.trim(), raw.replace(/\\/g, "/")]);
  const out = new Set<string>();
  for (let form of forms) {
    if (/^file:/i.test(form)) {
      try {
        form = fileURLToPath(form);
      } catch {
        continue;
      }
    }
    if (form === "~" || form.startsWith("~/"))
      form = join(spec.home_dir, form.slice(1));
    const absolute = resolve(spec.base_dir, form);
    out.add(absolute);
    out.add(followLinks(absolute));
  }
  return [...out];
}

type Targets = { path: string; label: string }[];
/**
 * Protected paths as resolved for one check, by `paths` list and `base_dir`: rule 1c asks about
 * many words against the same lists. Made per check, so a symlink changed later is seen.
 */
export type TargetCache = WeakMap<
  ProtectedPaths["paths"],
  Map<string, Targets>
>;

function targetsOf(spec: ProtectedPaths, cache?: TargetCache): Targets {
  const byBase = cache?.get(spec.paths) ?? new Map<string, Targets>();
  const known = byBase.get(spec.base_dir);
  if (known) return known;
  const targets = spec.paths.flatMap(({ path, label }) => {
    const absolute = resolve(spec.base_dir, path);
    return [absolute, followLinks(absolute)].map((p) => ({
      path: fold(p),
      label,
    }));
  });
  byBase.set(spec.base_dir, targets);
  cache?.set(spec.paths, byBase);
  return targets;
}

const within = (path: string, dir: string) =>
  path === dir || path.startsWith(`${dir}/`);

/**
 * The first path param that points at something protected, or undefined. Writes (risk >= 1) are
 * also refused on a directory that contains a protected path: moving or deleting it would too.
 * More values or deeper nesting than it checks is denied at once (`unchecked`). An over-long path
 * comes last, so a readable hit wins: denied for a read, `review` for a write.
 */
export function findProtectedPath(
  params: unknown,
  spec: ProtectedPaths,
  risk: number,
  cache?: TargetCache,
): ProtectedPathHit | undefined {
  const protectedPaths = targetsOf(spec, cache);
  const names = new Set(
    spec.paths
      .map(({ path }) => basename(path).toLowerCase())
      .filter((name) => extname(name) !== ""),
  );
  const { values, capped } = pathValues(params, names);
  // More than it checks is denied whatever the rest says: no need to resolve any of it.
  if (capped !== undefined)
    return {
      param: capped,
      what: "",
      unchecked: "more than 1,000, or nested deeper than 32",
    };
  let long: string | undefined;
  for (const { param, value } of values) {
    if (Buffer.byteLength(value) > MAX_PATH_BYTES) {
      long ??= param;
      continue;
    }
    // A bare distinctive name (`approver.key`) is that file, wherever the call means it to be.
    const bare = value.replace(INVISIBLE, "").trim().toLowerCase();
    if (DISTINCTIVE_NAMES.has(bare)) {
      const named = spec.paths.find(
        (p) => basename(p.path).toLowerCase() === bare,
      );
      if (named) return { param, what: named.label };
    }
    for (const candidate of candidates(value, spec)) {
      const folded = fold(candidate);
      const segments = folded.split("/");
      if (segments.some((s) => s.startsWith(".env")))
        return { param, what: "a .env file" };
      if (segments.at(-1) === "consent.config.json")
        return { param, what: "a Consent Layer config file" };
      for (const target of protectedPaths) {
        if (
          within(folded, target.path) ||
          (risk >= 1 && within(target.path, folded))
        )
          return { param, what: target.label };
      }
    }
  }
  if (long === undefined) return undefined;
  return {
    param: long,
    what: "",
    unchecked: "one is longer than 4,096 bytes",
    ...(risk >= 1 ? { review: true as const } : {}),
  };
}
