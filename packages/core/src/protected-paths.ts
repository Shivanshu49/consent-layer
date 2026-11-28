import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { tokenize } from "./manifest.js";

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
const MAX_DEPTH = 4;
const MAX_VALUES = 200;
const MAX_LINK_HOPS = 40;
const INVISIBLE = /[\u00AD\u200B-\u200F\u2060-\u2064\uFEFF]/g;

/** A param name that carries file paths (`path`, `files`, `target_dir`, ...). */
export const isPathName = (name: string) =>
  tokenize(name).some((t) => PATH_WORDS.has(t));

/** String values of path-like params, at any depth (`{ files: [{ path }] }`), as `param` -> value. */
function pathValues(params: unknown): { param: string; value: string }[] {
  const out: { param: string; value: string }[] = [];
  const walk = (value: unknown, depth: number, param: string | undefined) => {
    if (out.length >= MAX_VALUES || depth > MAX_DEPTH) return;
    if (typeof value === "string") {
      if (param !== undefined) out.push({ param, value });
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1, param);
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value))
        walk(item, depth + 1, isPathName(key) ? key : param);
    }
  };
  walk(params, 0, undefined);
  return out;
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

/**
 * Follows symlinks like the OS would, including through missing files and dangling links (a
 * write through `notes -> .env` creates `.env`).
 */
function followLinks(path: string, hops = 0): string {
  try {
    return realpathSync.native(path);
  } catch {
    // Missing, a loop, or a dangling link: resolve the parent, then this name.
  }
  const parent = dirname(path);
  if (parent === path || hops > MAX_LINK_HOPS) return path;
  const here = join(followLinks(parent, hops + 1), basename(path));
  try {
    if (lstatSync(here).isSymbolicLink())
      return followLinks(resolve(dirname(here), readlinkSync(here)), hops + 1);
  } catch {
    // does not exist (yet)
  }
  return here;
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

const within = (path: string, dir: string) =>
  path === dir || path.startsWith(`${dir}/`);

/**
 * The first path param that points at something protected, or undefined. Writes (risk >= 1) are
 * also refused on a directory that contains a protected path: moving or deleting it would too.
 */
export function findProtectedPath(
  params: unknown,
  spec: ProtectedPaths,
  risk: number,
): ProtectedPathHit | undefined {
  const protectedPaths = spec.paths.flatMap(({ path, label }) => {
    const absolute = resolve(spec.base_dir, path);
    return [absolute, followLinks(absolute)].map((p) => ({
      path: fold(p),
      label,
    }));
  });
  for (const { param, value } of pathValues(params)) {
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
  return undefined;
}
