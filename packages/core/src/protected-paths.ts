import { lstatSync, readlinkSync } from "node:fs";
import { userInfo } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { tokenize } from "./manifest.js";
import { readBounded } from "./read-bounded.js";
import { isContentKey } from "./redact.js";

export const POLICY_SAVE_FILE = ".consent.config.json.save";
const isConfigName = (name: string | undefined) =>
  name === "consent.config.json" || name === POLICY_SAVE_FILE;
// A global gateway can also reach the settings that launch another project's gateway.
const isMcpSettings = (path: string) =>
  path.endsWith("/.cursor/mcp.json") ||
  path.endsWith("/claude_desktop_config.json");

/**
 * What no agent may read or change through a tool, whatever the policies say: `.env*` and
 * `consent.config.json` and its temporary copy by name anywhere, plus specific files and directories (the gateway's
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
        /**
         * A key, a credential or the directory that holds them: reading a directory that holds it
         * is denied too, at any risk (a search over `~` would read it). Without it, only writes to
         * such a directory are.
         */
        secret: z.boolean().optional(),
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
   * MAX_PATH_BYTES, a `file:` URL it cannot read, a `/proc` path that depends on the process, a
   * check that took too long): the call does not run (fail closed).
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
  "approver.pub",
  "audit-checkpoints.log",
]);
const MAX_LINK_HOPS = 40;
/** Param names (whole tokens) for the directory a tool works in, not one it writes: `repo_path`, `cwd`. */
const CONTEXT_WORDS = new Set([
  "repo",
  "repos",
  "repository",
  "repositories",
  "cwd",
  "workdir",
  "working",
  "workspace",
  "project",
]);
const INVISIBLE = /[\u00AD\u200B-\u200F\u2060-\u2064\uFEFF]/g;

/** A param name that carries file paths (`path`, `files`, `target_dir`, ...). */
export const isPathName = (name: string) =>
  tokenize(name).some((t) => PATH_WORDS.has(t));

/**
 * A param name for the directory a tool works in (`repo_path`, `cwd`, `workspace`): a write there
 * does not write the directory itself, so holding the config file or the state directory is fine.
 */
export const isContextName = (name: string) =>
  tokenize(name).some((t) => CONTEXT_WORDS.has(t));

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
  if (TILDE_USER.test(v)) return true;
  const normalized = v.replace(/\\/g, "/").normalize("NFKC").toLowerCase();
  if (isMcpSettings("/" + normalized)) return true;
  const name = basename(normalized);
  return name.startsWith(".env") || isConfigName(name) || names.has(name);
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
        /^\.+$/.test(segment)
          ? segment
          : segment.replace(/(?<![. ])[. ]+$/, ""),
      )
      .join("/")
  );
}

/** `~name` or `~name/...`: that user's home, as a shell or Python's expanduser() reads it. */
const TILDE_USER = /^~([A-Za-z_][A-Za-z0-9_.-]*\$?)(?=[/\\]|$)/;

// ponytail: read once per process; a user added later needs a restart to be looked up here.
let passwd: Map<string, string> | undefined;
const MAX_PASSWD = 16 * 1024 * 1024;
function passwdHome(user: string): string | undefined {
  if (!passwd) {
    passwd = new Map();
    try {
      for (const line of readBounded("/etc/passwd", MAX_PASSWD).split("\n")) {
        const fields = line.split(":");
        if (fields[0] && fields[5]) passwd.set(fields[0], fields[5]);
      }
    } catch {
      // no /etc/passwd (macOS keeps users elsewhere): the guesses below still apply
    }
  }
  return passwd.get(user);
}

/**
 * Every form `~` or `~name` may take: the home dir for `~`; for `~name`, the text as written (an
 * unknown user leaves it alone), then yours if it is you, that user's home from /etc/passwd and a
 * sibling of yours (`/home/name`). Anything else is returned as it is.
 */
export function expandHome(
  path: string,
  spec: Pick<ProtectedPaths, "home_dir">,
): string[] {
  if (path === "~" || path.startsWith("~/") || path.startsWith("~\\"))
    return [spec.home_dir + path.slice(1)];
  const m = TILDE_USER.exec(path);
  if (!m) return [path];
  const user = m[1]!;
  const rest = path.slice(m[0].length);
  // Most likely first: you, then /etc/passwd, then a sibling of your home (`/home/name`).
  const homes = new Set<string>();
  try {
    if (userInfo().username === user) homes.add(spec.home_dir);
  } catch {
    // no user name for this uid
  }
  const known = passwdHome(user);
  if (known) homes.add(known);
  homes.add(join(dirname(resolve(spec.home_dir)), user));
  return [path, ...[...homes].map((home) => home + rest)];
}

/**
 * Paths whose meaning depends on the process that opens them: `/proc/self/cwd` is the gateway's
 * working directory here and the tool server's there, so no check here can say where it leads.
 */
const PROCESS_RELATIVE =
  /^\/proc\/[^/]+(?:\/task\/[^/]+)?\/(?:cwd|root|fd|map_files)(?:\/|$)/;

type Resolved = { path: string } | { unresolved: string };

/**
 * Where the kernel would take `path`: one component at a time, each symlink followed before a
 * `..` after it is applied (`link/..` is the link target's parent, not the link's), through
 * missing parts and dangling links too (a write through `notes -> .env` creates `.env`). Below a
 * part that does not exist nothing can be a link, so it is not looked up. MAX_LINK_HOPS counts
 * links; more, or a `/proc/<pid>/cwd|root|fd` path, cannot be resolved here.
 */
function resolveLikeKernel(
  path: string,
  links: TargetCache["links"] = new Map(),
): Resolved {
  const pending = path.split("/").reverse();
  const out: string[] = [];
  /** `/a`, `/a/b`, ...: the path so far at each depth, built once. */
  const prefixes: string[] = [];
  /** Index in `out` of the first part that does not exist (nothing below it is looked up). */
  let missing = Number.POSITIVE_INFINITY;
  let hops = 0;
  while (pending.length > 0) {
    const part = pending.pop()!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      out.pop();
      prefixes.pop();
      if (out.length <= missing) missing = Number.POSITIVE_INFINITY;
      continue;
    }
    out.push(part);
    const here = `${prefixes.at(-1) ?? ""}/${part}`;
    prefixes.push(here);
    if (here.startsWith("/proc/") && PROCESS_RELATIVE.test(here))
      return { unresolved: "a /proc path that depends on the process" };
    if (out.length - 1 > missing) continue;
    let link = links.get(here);
    if (link === undefined) {
      try {
        const stat = lstatSync(here, { throwIfNoEntry: false });
        link = !stat ? null : stat.isSymbolicLink() ? readlinkSync(here) : "";
      } catch {
        link = null; // no permission, a file used as a directory: the kernel would stop too
      }
      links.set(here, link);
    }
    if (link === null) {
      missing = out.length - 1;
      continue;
    }
    if (link === "") continue;
    if (++hops > MAX_LINK_HOPS)
      return { unresolved: "more than 40 symbolic links" };
    out.pop();
    prefixes.pop();
    if (link.startsWith("/")) out.length = prefixes.length = 0;
    pending.push(...link.split("/").reverse());
  }
  return { path: `/${out.join("/")}` };
}

/**
 * Strict `file:` URLs only: `file:///x` or `file:/x`, no host (not even `localhost`), no encoded
 * `/` or `\\` (`%2F`, `%5C`), one Node can turn into a path. Anything else is undefined: a server
 * may read it differently (Python's url2pathname drops the host and decodes `%2F`).
 */
function fileUrlPath(value: string): string | undefined {
  if (!/^file:(?:\/\/\/|\/(?!\/))/i.test(value) || /%(?:2f|5c)/i.test(value))
    return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "file:" && url.host === ""
      ? fileURLToPath(url)
      : undefined;
  } catch {
    return undefined;
  }
}

type Reachable = { paths: string[]; unresolved?: string } | { refuse: string };

/**
 * Every absolute form a value may reach: as written and trimmed, `\` as `/`, `~` and `~name`
 * expanded, `file:` turned into its path; each both normalised first (as Node's path.resolve() and
 * the servers that use it do) and resolved like the kernel (as a plain open() does).
 */
function reachable(
  value: string,
  spec: ProtectedPaths,
  cache: TargetCache,
): Reachable {
  // One home directory per check, so the folder and the value are the whole question.
  const key = `${spec.base_dir}\0${value}`;
  let known = cache.reachable.get(key);
  if (!known)
    cache.reachable.set(
      key,
      (known = workOutReachable(value, spec, cache.links)),
    );
  return known;
}

function workOutReachable(
  value: string,
  spec: ProtectedPaths,
  links: TargetCache["links"],
): Reachable {
  const raw = value.replace(INVISIBLE, "");
  const forms = new Set([raw, raw.trim(), raw.replace(/\\/g, "/")]);
  const out = new Set<string>();
  let unresolved: string | undefined;
  for (const written of forms) {
    let form = written;
    if (/^file:/i.test(form.trim())) {
      const path = fileUrlPath(form.trim());
      if (path === undefined)
        return {
          refuse:
            "a file: URL with a host or an encoded separator, or one that cannot be read",
        };
      form = path;
    }
    for (const expanded of expandHome(form, spec)) {
      const lexical = resolve(spec.base_dir, expanded);
      out.add(lexical);
      const asWritten = isAbsolute(expanded)
        ? expanded
        : `${spec.base_dir}/${expanded}`;
      for (const start of new Set([lexical, asWritten])) {
        const real = resolveLikeKernel(start, links);
        if ("path" in real) out.add(real.path);
        else unresolved ??= real.unresolved;
      }
    }
  }
  return { paths: [...out], ...(unresolved ? { unresolved } : {}) };
}

type Targets = { path: string; label: string; secret: boolean }[];
/**
 * What one check has looked up: protected paths as resolved, per `paths` list and `base_dir` (rule
 * 1c asks about many words against the same lists), and each lstat answer (a link's target, "" for
 * not a link, null for missing), so values sharing a directory share its lookups. Made per check,
 * so a symlink changed later is seen.
 */
export interface TargetCache {
  targets: WeakMap<ProtectedPaths["paths"], Map<string, Targets>>;
  links: Map<string, string | null>;
  /** What reachable() found, by `base_dir` and value: rule 1c asks several times about one word. */
  reachable: Map<string, Reachable>;
}
export const newTargetCache = (): TargetCache => ({
  targets: new WeakMap(),
  links: new Map(),
  reachable: new Map(),
});

function targetsOf(spec: ProtectedPaths, cache: TargetCache): Targets {
  const byBase = cache.targets.get(spec.paths) ?? new Map<string, Targets>();
  const known = byBase.get(spec.base_dir);
  if (known) return known;
  const targets = spec.paths.flatMap(({ path, label, secret = false }) => {
    const absolute = resolve(spec.base_dir, path);
    const real = resolveLikeKernel(absolute, cache.links);
    return [...new Set([absolute, "path" in real ? real.path : absolute])].map(
      (p) => ({ path: fold(p), label, secret }),
    );
  });
  byBase.set(spec.base_dir, targets);
  cache.targets.set(spec.paths, byBase);
  return targets;
}

const within = (path: string, dir: string) =>
  path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/**
 * Every absolute form a value may reach (see reachable()), for checks of their own (rule 1c: does
 * a write land on a file that runs later?). None for a `file:` URL it cannot read.
 */
export function pathForms(
  value: string,
  spec: ProtectedPaths,
  cache: TargetCache = newTargetCache(),
): string[] {
  const r = reachable(value, spec, cache);
  return "refuse" in r ? [] : r.paths;
}

/** What one path-like value reaches. */
export interface PathReach {
  /** It is, or is inside, a protected path, a `.env*` file or a `consent.config.json`. */
  inside?: string;
  /** It is a directory that holds a protected path: a secret one if any. */
  holds?: { what: string; secret: boolean };
  /** A `file:` URL with a host or encoded separators, or one that cannot be read: always denied. */
  refuse?: string;
  /** Where it leads cannot be worked out here (a `/proc` path, a link loop). */
  unresolved?: string;
}

/** Where one value leads, against the protected paths (resolved once per `cache`). */
export function pathReach(
  value: string,
  spec: ProtectedPaths,
  cache: TargetCache = newTargetCache(),
): PathReach {
  const r = reachable(value, spec, cache);
  if ("refuse" in r) return { refuse: r.refuse };
  const targets = targetsOf(spec, cache);
  let holds: PathReach["holds"];
  for (const candidate of r.paths) {
    const folded = fold(candidate);
    const segments = folded.split("/");
    if (segments.some((s) => s.startsWith(".env")))
      return { inside: "a .env file" };
    if (isConfigName(segments.at(-1)))
      return { inside: "a Consent Layer config file" };
    if (isMcpSettings(folded)) return { inside: "an MCP client settings file" };
    for (const target of targets) {
      if (within(folded, target.path)) return { inside: target.label };
      if (
        within(target.path, folded) &&
        (!holds || (target.secret && !holds.secret))
      )
        holds = {
          what: `a directory that holds ${target.label}`,
          secret: target.secret,
        };
    }
  }
  return {
    ...(holds ? { holds } : {}),
    ...(r.unresolved ? { unresolved: r.unresolved } : {}),
  };
}

/**
 * The first path param that points at something protected, or undefined. A directory that holds
 * a secret path (a key, a credential, their directory) is refused at any risk: a search or a
 * listing over `~` would read them. One that holds any other protected path is refused to writes
 * (moving or deleting it would reach them), except through a param for the directory a tool works
 * in (`repo_path`, `cwd`). What it could not check comes last (`unchecked`), so a readable hit
 * always wins: denied for a read, and for a write too past MAX_VALUES or MAX_DEPTH; a write's
 * over-long or unresolvable path is `review`. A `file:` URL it cannot read is always denied.
 */
export function findProtectedPath(
  params: unknown,
  spec: ProtectedPaths,
  risk: number,
  cache: TargetCache = newTargetCache(),
): ProtectedPathHit | undefined {
  const names = new Set(
    spec.paths
      .map(({ path }) => basename(path).toLowerCase())
      .filter((name) => extname(name) !== ""),
  );
  const { values, capped } = pathValues(params, names);
  let unchecked: { param: string; why: string } | undefined;
  // The same value twice (1,000 copies of one path) is looked at once.
  const seen = new Map<string, PathReach>();
  for (const { param, value } of values) {
    if (Buffer.byteLength(value) > MAX_PATH_BYTES) {
      unchecked ??= { param, why: "one is longer than 4,096 bytes" };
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
    let reach = seen.get(value);
    if (!reach) seen.set(value, (reach = pathReach(value, spec, cache)));
    if (reach.refuse) return { param, what: "", unchecked: reach.refuse };
    if (reach.inside) return { param, what: reach.inside };
    if (
      reach.holds &&
      (reach.holds.secret || (risk >= 1 && !isContextName(param)))
    )
      return { param, what: reach.holds.what };
    if (reach.unresolved) unchecked ??= { param, why: reach.unresolved };
  }
  if (capped !== undefined)
    return {
      param: capped,
      what: "",
      unchecked: "more than 1,000, or nested deeper than 32",
    };
  if (unchecked === undefined) return undefined;
  return {
    param: unchecked.param,
    what: "",
    unchecked: unchecked.why,
    ...(risk >= 1 ? { review: true as const } : {}),
  };
}
