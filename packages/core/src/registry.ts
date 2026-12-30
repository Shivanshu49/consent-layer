/**
 * A registry says which versions of a tool server somebody reviewed, how risky their tools are, and
 * which servers nobody can use any more. It is one signed file, so any web server can offer it.
 * All it can do is warn, raise a risk, and refuse a server: it never lowers anything.
 */
import { createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { basename } from "node:path";
import { z } from "zod";
import { canonicalJson } from "./canonical-json.js";
import type { ServerConfig } from "./gateway-config.js";
import { type Manifest, ManifestSchema } from "./manifest.js";
import { stricter } from "./settle-manifest.js";

/**
 * `npm:@scope/name`, `pypi:name`, `oci:ghcr.io/owner/image`, or the address of a remote server.
 * Only the spelling that we give a config too: a revocation of `oci:redis` would never count.
 */
const ServerId = z
  .string()
  .max(300)
  .refine((id) => {
    const [, kind, name = ""] = /^(npm|pypi|oci):(.*)$/.exec(id) ?? [];
    if (kind) return PACKAGE[kind as Kind](name)?.id === id;
    return new RegExp(`^${ADDRESS.source}$`).test(id) && remote(id)?.id === id;
  }, "must be exactly like npm:@scope/name, pypi:name, oci:docker.io/owner/image or https://host/path");
/** An exact version of a package, or the digest of an image. */
const Version = z.string().max(100);
type Named = { id: string; versions?: string[] | undefined };
/** Each version must be one that a config can name exactly. A remote server has none. */
const namesVersions: z.core.CheckFn<Named[]> = ({ value, issues }) => {
  for (const [i, { id, versions }] of value.entries())
    if (versions && !versions.every((it) => isExact(id, it)))
      issues.push({
        code: "custom",
        input: versions,
        path: [i, "versions"],
        message:
          "must be exact versions, such as 1.2.3 or sha256:…, and an address has none",
      });
};
const Plain = z.string().regex(/^[\x20-\x7e]+$/);

export const RegistryIndexSchema = z.strictObject({
  registry_version: z.literal("0.1"),
  name: Plain.max(100),
  issued_at: z.iso.datetime(),
  /** After this, its silence says nothing: a server may be revoked since. */
  expires_at: z.iso.datetime(),
  servers: z
    .array(
      z.strictObject({
        id: ServerId,
        /** The reviewed versions. Absent for a remote server: nobody can see its version. */
        versions: z.array(Version).min(1).max(1000).optional(),
        /** The exact name of a tool, and what the reviewers say about it. */
        tools: z.record(z.string().min(1).max(200), ManifestSchema),
      }),
    )
    .max(10_000)
    .check(namesVersions)
    .refine((all) => all.every((it) => it.versions ?? isAddress(it.id)), {
      error: "name the versions that were reviewed",
    })
    .refine((all) => new Set(all.map((it) => it.id)).size === all.length, {
      error: "a server is there twice",
    }),
  revoked: z
    .array(
      z.strictObject({
        id: ServerId,
        /** Absent: every version. */
        versions: z.array(Version).min(1).max(1000).optional(),
        reason: Plain.max(300),
        since: z.iso.datetime(),
      }),
    )
    .max(10_000)
    .check(namesVersions),
});
export type RegistryIndex = z.infer<typeof RegistryIndexSchema>;
export type RegistryEntry = RegistryIndex["servers"][number];

/** Neither its reader nor its author takes a longer file. */
export const MAX_REGISTRY_BYTES = 10_000_000;

/** `index` stays unread until its signature counts. */
const SignedRegistrySchema = z.strictObject({
  index: z.unknown(),
  signature: z.base64().length(88),
});

const signed = (index: unknown) =>
  Buffer.from(canonicalJson({ purpose: "consent-layer/registry/v1", index }));

/** `key`: an Ed25519 private key. The result is the file that a registry offers. */
export function signRegistry(index: RegistryIndex, key: KeyObject): string {
  const parsed = RegistryIndexSchema.parse(index);
  const signature = sign(null, signed(parsed), key).toString("base64");
  const text = `${JSON.stringify({ index: parsed, signature }, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_REGISTRY_BYTES)
    throw new Error("the registry is too large: at most 10 MB");
  return text;
}

/** The public key of a registry, as its user writes it into the config: 32 bytes as base64. */
export const RegistryKey = z
  .string()
  .regex(/^[A-Za-z0-9+/]{43}=$/, "must be 32 bytes as base64 (44 characters)");

/**
 * Throws if the text is not an index that the owner of `publicKey` signed. The error never quotes
 * a file that nobody signed: a user or an agent could read it.
 */
export function openRegistry(text: string, publicKey: string): RegistryIndex {
  const file = (() => {
    try {
      const { data } = SignedRegistrySchema.safeParse(JSON.parse(text));
      return data && { ...data, message: signed(data.index) };
    } catch {
      return undefined;
    }
  })();
  if (!file) throw new Error("it is no signed registry");
  const x = Buffer.from(publicKey, "base64").toString("base64url");
  const key = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x },
    format: "jwk",
  });
  const signature = Buffer.from(file.signature, "base64");
  if (!verify(null, file.message, key, signature))
    throw new Error("its signature does not match public_key");
  const { data, error } = RegistryIndexSchema.safeParse(file.index);
  if (data) return data;
  // One of them: thousands together can be too long for a text.
  const [issue] = error.issues;
  throw new Error(
    `its content is wrong at ${issue?.path.join(".")}: ${issue?.message}`.slice(
      0,
      300,
    ),
  );
}

export interface ServerVersion {
  id: string;
  /** Absent: the config does not pin one, so it can be another one at each start. */
  version?: string;
}

type Kind = "npm" | "pypi" | "oci";
const NUMBER = "(?:0|[1-9]\\d*)";
/** The one spelling of each version (SemVer, PEP 440, a digest). Any other one is not exact. */
const EXACT: Record<Kind, RegExp> = {
  npm: new RegExp(
    `^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-(?:${NUMBER}|\\d*[A-Za-z-][\\dA-Za-z-]*)(?:\\.(?:${NUMBER}|\\d*[A-Za-z-][\\dA-Za-z-]*))*)?$`,
  ),
  pypi: new RegExp(
    `^${NUMBER}(?:\\.${NUMBER})*(?:(?:a|b|rc)${NUMBER})?(?:\\.post${NUMBER})?(?:\\.dev${NUMBER})?$`,
  ),
  oci: /^sha256:[0-9a-f]{64}$/,
};
const isAddress = (id: string) => /^https?:/.test(id);
const isExact = (id: string, version: string) =>
  !isAddress(id) &&
  version.length <= 100 &&
  EXACT[id.slice(0, id.indexOf(":")) as Kind].test(version);
/** 0.4 and 0.4.0 are the same version on PyPI. */
const release = (id: string, version: string) =>
  id.startsWith("pypi:")
    ? version.replace(/(?:\.0)+(?=$|a|b|rc|\.post|\.dev)/, "")
    : version;
const includes = (id: string, versions: string[], version: string) =>
  versions.some((it) => release(id, it) === release(id, version));
const named = (id: string, version = ""): ServerVersion => ({
  id,
  ...(isExact(id, version) ? { version } : {}),
});

/** A tag or a range, such as `latest` or `^1.2`: no version, but still this package. */
const RANGE = /^[\w.^~<>=!*|,+ -]*$/;
function npm(word: string): ServerVersion | undefined {
  const [, name, version = ""] =
    /^((?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*)(?:@(.*))?$/.exec(
      word,
    ) ?? [];
  // `name@npm:other` and `name@github:…` install something else.
  return name && RANGE.test(version)
    ? named(`npm:${name}`, version)
    : undefined;
}
function pypi(word: string): ServerVersion | undefined {
  const [, name, how = "", version = ""] =
    /^([A-Za-z0-9][\w.-]*)(?:\s*\[[^\]]*\])?\s*(?:(===?|@|(?=[<>~!]))\s*(.*))?$/.exec(
      word,
    ) ?? [];
  if (!name || !RANGE.test(version)) return undefined;
  const id = `pypi:${name.toLowerCase().replace(/[-_.]+/g, "-")}`;
  return named(id, how && version);
}
function oci(word: string): ServerVersion | undefined {
  const [, name, digest] =
    /^([a-z0-9][a-z0-9._/-]*(?::\d+\/[a-z0-9._/-]+)?)(?::[\w.-]+)?(?:@([\w:]*))?$/.exec(
      word,
    ) ?? [];
  if (!name) return undefined;
  const [host = "", ...path] = name.split("/");
  const hub = /^(?:(?:index|registry-1)\.)?docker\.io$/.test(host);
  const other = !hub && (/[.:]/.test(host) || host === "localhost");
  const image = hub ? path : [host, ...path];
  const full =
    other && path.length > 0
      ? name
      : `docker.io/${image.length === 1 ? "library/" : ""}${image.join("/")}`;
  // Somebody can move a tag to another image.
  return named(`oci:${full}`, digest);
}
const PACKAGE = { npm, pypi, oci };
/** Without what a shell can put behind it. */
const ADDRESS = /https?:\/\/[^\s?#@'"`|&;()<>]+/;
function remote(url: string): ServerVersion | undefined {
  if (!URL.canParse(url)) return undefined;
  const { protocol, host, pathname } = new URL(url);
  // `example.com.` is `example.com`.
  const name = host.replace(/\.(?=:|$)/, "");
  return { id: `${protocol}//${name}${pathname.replace(/(?<!\/)\/+$/, "")}` };
}

/** Options without a value. Any other one, and we do not guess which word is the package. */
const FLAGS: Record<string, RegExp> = {
  npx: /^(?:-y|--yes|-q|--quiet|--)$/,
  bunx: /^(?:-y|--bun|--)$/,
  uvx: /^(?:-q|--quiet|--)$/,
  pipx: /^(?:-q|--quiet|--)$/,
  image: /^(?:-[it]+|-d|--detach|--init|--interactive|--read-only|--rm|--tty)$/,
};
/**
 * Options of `docker run` with a value, as `--name x` or `--name=x`. Not --entrypoint and --rootfs:
 * then another program runs.
 */
const IMAGE_VALUE =
  /^(?:-[elmpuvw]|--(?:add-host|cap-add|cap-drop|cpus|env|env-file|label|memory|mount|name|network|platform|publish|pull|security-opt|tmpfs|user|volume|workdir))$/;
/** Another package index, another program with the same name, or code that loads first. */
const ELSEWHERE =
  /^(?:(?:npm|pnpm|yarn|bun|uv|pip|pipx|ld|dyld)_|python|node_(?:options|path)$|path$|home$|xdg_config_home$)/i;

/** Which word of the config is the package, and what it means. */
function starts(
  server: ServerConfig,
): { word: string; it: ServerVersion } | undefined {
  if ("url" in server) {
    const it = remote(server.url);
    return it && { word: server.url, it };
  }
  if (Object.keys(server.env ?? {}).some((name) => ELSEWHERE.test(name)))
    return undefined;
  // `./npx` is a program from a folder.
  if (/^[^/\\].*[/\\]/.test(server.command)) return undefined;
  let tool = basename(server.command).replace(/\.(?:cmd|exe)$/i, "");
  const words = [...server.args];
  if (/^(?:pnpm|yarn)$/.test(tool) && words.shift() === "dlx") tool = "npx";
  const image = /^(?:docker|podman)$/.test(tool);
  if ((image || tool === "pipx") && words.shift() !== "run") return undefined;
  const flags = Object.hasOwn(FLAGS, image ? "image" : tool)
    ? FLAGS[image ? "image" : tool]
    : undefined;
  if (!flags) return undefined;
  for (let word = words.shift(); word !== undefined; word = words.shift()) {
    const [, option = word, inline] = /^(--[a-z-]+)=(.*)$/s.exec(word) ?? [];
    if (image && IMAGE_VALUE.test(option)) {
      const value = inline ?? words.shift() ?? "";
      const isEnv = option === "-e" || option === "--env";
      if (isEnv && ELSEWHERE.test(value.split("=")[0] ?? "")) return undefined;
    } else if (!word.startsWith("-")) {
      const kind = image ? "oci" : /^(?:npx|bunx)$/.test(tool) ? "npm" : "pypi";
      const it = PACKAGE[kind](word);
      return it && { word, it };
    } else if (!flags.test(word)) return undefined;
  }
  return undefined;
}

/**
 * Which package the config starts for this server. Undefined if the command does not say it
 * plainly, for example for a program from a folder.
 */
export const serverVersion = (server: ServerConfig) => starts(server)?.it;

const USES: Record<Kind, RegExp> = {
  npm: /^(?:npx|bunx|pnpx|node|nodejs|npm|pnpm|yarn|bun)$/,
  pypi: /^(?:uvx?|pipx?|python[\d.]*)$/,
  oci: /^(?:docker|podman)$/,
};
const KINDS = Object.keys(USES) as Kind[];
/** What runs any other program, or takes a line of code. */
const SHELL = /^(?:env|(?:ba|da|fi|k|z)?sh|cmd|powershell|pwsh)$/;
const CODE = /^(?:-c|--call|-e|--eval)(?:=|$)/;
/**
 * From which indexes a command can take a package: the same name can be a good server on one and a
 * copy on another one. All of them for a shell, for code and for a program that we do not know.
 */
function indexes(command: string, args: string[]): Set<Kind> {
  const all = new Set(KINDS);
  const kindOf = (word: string) => KINDS.find((it) => USES[it].test(word));
  const own = kindOf(basename(command).replace(/\.(?:cmd|exe)$/i, ""));
  if (!own) return all;
  const found = new Set([own]);
  for (const arg of args) {
    // `docker run -e` is a variable, until the command inside the container starts.
    if (CODE.test(arg) && (own !== "oci" || found.size > 1)) return all;
    for (const [word] of arg.matchAll(/[\w.-]+/g)) {
      if (SHELL.test(word)) return all;
      const kind = kindOf(word);
      if (kind) found.add(kind);
    }
  }
  return found;
}

/**
 * Every package that some word of the command can mean, also inside a shell command or a path. For
 * a revocation, one is enough. Takes linear time: a command can have a whole script in it.
 */
function mentioned(server: ServerConfig): ServerVersion[] {
  const own = starts(server);
  if ("url" in server) return own ? [own.it] : [];
  const found = own ? [own.it] : [];
  const kinds = indexes(server.command, server.args);
  // `python -m acme_notes.server`, and `site-packages/acme_notes.py`.
  if (kinds.has("pypi"))
    for (const [, name = ""] of [server.command, ...server.args]
      .join(" ")
      .matchAll(/(?:\s-\w*m\s*["']?|-packages\/)(\w+)\./g))
      found.push(...[pypi(name)].flatMap((it) => it ?? []));
  // The package itself is not also one with the same name on another index.
  const texts = [
    server.command,
    basename(server.command),
    ...server.args.filter((arg) => arg !== own?.word),
  ];
  for (const text of texts) {
    const words = (kind: Kind, pattern: RegExp, folder: RegExp) =>
      [...(kinds.has(kind) ? text.matchAll(pattern) : [])].flatMap((match) => {
        const [word] = match;
        const at = match.index;
        const rest = text.slice(at + word.length, at + word.length + 200);
        const before = text.slice(Math.max(0, at - 20), at);
        // A part of a path is a package only where packages are installed, or in the address of one.
        const installed = folder.test(before) || rest.startsWith("/-/");
        return installed ||
          word.startsWith("@") ||
          !(/[@/]$/.test(before) || rest.startsWith("/"))
          ? [{ word: word.toLowerCase(), rest }]
          : [];
      });
    for (const { word, rest } of words(
      "npm",
      /(?<![\w.~-])(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*/g,
      /(?:^|\/)(?:node_modules|\.?bin)\/$/,
    )) {
      const [, version = ""] = /^@([^\s'"`]*)/.exec(rest) ?? [];
      // `1.2.4 || 1.2.3` and `1.2.0 - 1.2.9` are ranges.
      const range = /^\s+(?:\|\||-\s)/.test(rest.slice(version.length + 1));
      found.push(named(`npm:${word}`, range ? "" : version));
    }
    for (const { word, rest } of words(
      "pypi",
      /(?<![\w.-])[A-Za-z0-9][\w.-]*/g,
      /(?:^|\/)(?:site-packages|dist-packages|uv\/tools|pipx\/venvs|bin)\/$/,
    )) {
      const [, version] =
        /^\s*(?:\[[^\]]*\]\s*)?(?:===?|@)\s*([^\s'"`]+)/.exec(rest) ?? [];
      const it = pypi(word);
      if (it) found.push(named(it.id, version));
    }
    for (const [word] of kinds.has("oci")
      ? text
          .replaceAll("docker://", " ")
          .matchAll(/(?<![\w./@:-])\w[\w./:-]*(?:@[\w:]*)?/g)
      : []) {
      const it = oci(word.toLowerCase());
      if (it) found.push(it);
    }
    for (const [word] of text.matchAll(new RegExp(ADDRESS, "gi"))) {
      const it = remote(word);
      if (it) found.push(it);
    }
  }
  return found;
}

/** Only for the words of an approval, the gravest one. */
export type RegistryWarning =
  "unlisted" | "other_version" | "maybe_revoked" | "no_list";
export interface RegistryState {
  /** The registry revoked it: it must not start, and nothing of it runs. */
  revoked?: string;
  /** We cannot tell if it is a revoked version: every call asks. */
  unclear?: string;
  warning?: RegistryWarning;
  /** What the reviewers say about its tools. It counts where it is stricter. */
  tools: RegistryEntry["tools"];
}

export function registryState(
  index: RegistryIndex,
  server: ServerConfig,
): RegistryState {
  const own = serverVersion(server);
  const all = mentioned(server);
  const ids = new Set(all.map((it) => it.id));
  // Not only of the server that we are sure about: a strange option must not lower a risk.
  const tools = new Map<string, Manifest>();
  for (const it of index.servers)
    if (ids.has(it.id))
      for (const [name, manifest] of Object.entries(it.tools)) {
        const known = tools.get(name);
        tools.set(name, known ? stricter(manifest, known) : manifest);
      }
  const entry = index.servers.find((it) => it.id === own?.id);
  const reviewed =
    entry &&
    (!entry.versions ||
      (own?.version !== undefined &&
        includes(entry.id, entry.versions, own.version)));
  const state: RegistryState = {
    // Of another version too: what was risky there is not harmless here.
    tools: Object.fromEntries(tools),
    ...(reviewed ? {} : { warning: entry ? "other_version" : "unlisted" }),
  };
  for (const { id, versions, reason: text } of index.revoked) {
    if (!ids.has(id)) continue;
    // It is quoted, so it cannot end the quote.
    const reason = text.replaceAll('"', "'");
    for (const { version } of all.filter((it) => it.id === id))
      if (!versions || (version && includes(id, versions, version)))
        return {
          ...state,
          revoked: `${id} is revoked. The registry says: "${reason}"`,
        };
      else if (!version) {
        state.warning = "maybe_revoked";
        state.unclear = `The registry revoked some versions of ${id}, and nobody can tell from your config if this is one of them. It says: "${reason}"`;
      }
  }
  return state;
}

/** What the reason of an approval says about the server. */
export const REGISTRY_WARNINGS: Record<RegistryWarning, string> = {
  unlisted: "Nobody reviewed this tool server: it is not in your registry.",
  other_version:
    "Your registry has this tool server, but nobody reviewed the version that you use, or your config does not name one.",
  maybe_revoked:
    "Your registry revoked some versions of this tool server, and nobody can tell if you use one of them.",
  no_list:
    "Your gateway has no list of your registry that counts now, so this tool server can be a revoked one.",
};
