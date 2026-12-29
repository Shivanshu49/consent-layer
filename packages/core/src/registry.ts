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
import { ManifestSchema } from "./manifest.js";

/** `npm:@scope/name`, `pypi:name`, `oci:ghcr.io/owner/image`, or the address of a remote server. */
const ServerId = z
  .string()
  .max(300)
  .regex(
    /^(?:(?:npm|pypi|oci):[a-z0-9@][a-z0-9@/._~:-]*|https?:\/\/[^\s?#@]+)$/,
    "must be like npm:@scope/name, pypi:name, oci:ghcr.io/owner/image or https://host/path",
  );
/** An exact version of a package, or the digest of an image. */
const Version = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+:_-]{0,99}$/);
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
    .max(10_000),
});
export type RegistryIndex = z.infer<typeof RegistryIndexSchema>;
export type RegistryEntry = RegistryIndex["servers"][number];

const SignedRegistrySchema = z.strictObject({
  index: RegistryIndexSchema,
  signature: z.base64().length(88),
});

const signed = (index: RegistryIndex) =>
  Buffer.from(canonicalJson({ purpose: "consent-layer/registry/v1", index }));

/** `key`: an Ed25519 private key. The result is the file that a registry offers. */
export function signRegistry(index: RegistryIndex, key: KeyObject): string {
  const parsed = RegistryIndexSchema.parse(index);
  const signature = sign(null, signed(parsed), key).toString("base64");
  return `${JSON.stringify({ index: parsed, signature }, null, 2)}\n`;
}

/** The public key of a registry, as its user writes it into the config: 32 bytes as base64. */
export const RegistryKey = z
  .string()
  .regex(/^[A-Za-z0-9+/]{43}=$/, "must be 32 bytes as base64 (44 characters)");

/** Throws if the text is not an index that the owner of `publicKey` signed. */
export function openRegistry(text: string, publicKey: string): RegistryIndex {
  const { index, signature } = SignedRegistrySchema.parse(JSON.parse(text));
  const x = Buffer.from(publicKey, "base64").toString("base64url");
  const key = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x },
    format: "jwk",
  });
  if (!verify(null, signed(index), key, Buffer.from(signature, "base64")))
    throw new Error("its signature does not match public_key");
  return index;
}

export interface ServerVersion {
  id: string;
  /** Absent: the config does not pin one, so it can be another one at each start. */
  version?: string;
}

const EXACT = /^\d+\.\d+(?:\.\d+)*(?:[-+.]?[0-9A-Za-z][0-9A-Za-z.+-]*)?$/;
/** A tag or a range, such as `latest` or `^1.2`: no version, but still this package. */
const RANGE = /^[0-9A-Za-z.^~<>=*|, -]+$/;
function npm(word: string): ServerVersion | undefined {
  const [, name, version] =
    /^((?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*)(?:@(.*))?$/.exec(
      word,
    ) ?? [];
  // `name@npm:other` and `name@github:…` install something else.
  if (!name || (version && !RANGE.test(version))) return undefined;
  const exact = version && EXACT.test(version) && version.split(".").length > 2;
  return { id: `npm:${name}`, ...(exact ? { version } : {}) };
}
function pypi(word: string): ServerVersion | undefined {
  const [, name, version] =
    /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:(?:==|@)(.*))?$/.exec(word) ?? [];
  if (!name || (version && !RANGE.test(version))) return undefined;
  const id = `pypi:${name.toLowerCase().replace(/[-_.]+/g, "-")}`;
  return { id, ...(version && EXACT.test(version) ? { version } : {}) };
}
function oci(word: string): ServerVersion | undefined {
  const [, name, digest] =
    /^([a-z0-9][a-z0-9._/-]*(?::\d+\/[a-z0-9._/-]+)?)(?::[\w.-]+)?(?:@(sha256:[0-9a-f]{64}))?$/.exec(
      word,
    ) ?? [];
  if (!name) return undefined;
  const [host = "", ...path] = name.split("/");
  const full =
    path.length === 0
      ? `docker.io/library/${name}`
      : /[.:]/.test(host) || host === "localhost"
        ? name
        : `docker.io/${name}`;
  // Somebody can move a tag to another image.
  return { id: `oci:${full}`, ...(digest ? { version: digest } : {}) };
}
function remote(url: string): ServerVersion {
  const { protocol, host, pathname } = new URL(url);
  return { id: `${protocol}//${host}${pathname.replace(/\/+$/, "")}` };
}

/** Options without a value. Any other one, and we do not guess which word is the package. */
const FLAGS: Record<string, RegExp> = {
  npx: /^(?:-y|--yes|-q|--quiet|--)$/,
  bunx: /^(?:-y|--bun|--)$/,
  uvx: /^(?:-q|--quiet|--)$/,
  pipx: /^(?:-q|--quiet|--)$/,
  image:
    /^(?:-[it]+|-d|--detach|--init|--interactive|--read-only|--rm|--tty|--[a-z-]+=.*)$/,
};
/** Options of `docker run` with a value. Not --entrypoint: then another program runs. */
const IMAGE_VALUE =
  /^(?:-[elmpuvw]|--(?:add-host|cap-add|cap-drop|cpus|env|env-file|label|memory|mount|name|network|platform|publish|pull|security-opt|tmpfs|user|volume|workdir))$/;
/** Another package index, or code that loads before the package. */
const ELSEWHERE = /^(?:npm_config_|uv_|pip_|node_options$|python)/i;

/**
 * Which package the config starts for this server. Undefined if the command does not say it
 * plainly, for example for a program from a folder.
 */
export function serverVersion(server: ServerConfig): ServerVersion | undefined {
  if ("url" in server) return remote(server.url);
  if (Object.keys(server.env ?? {}).some((name) => ELSEWHERE.test(name)))
    return undefined;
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
    if (image && IMAGE_VALUE.test(word)) words.shift();
    else if (!word.startsWith("-"))
      return image
        ? oci(word)
        : /^(?:npx|bunx)$/.test(tool)
          ? npm(word)
          : pypi(word);
    else if (!flags.test(word)) return undefined;
  }
  return undefined;
}

/** Every package that some word of the command can mean. For a revocation, one is enough. */
function mentioned(server: ServerConfig): ServerVersion[] {
  if ("url" in server) return [remote(server.url)];
  return [server.command, ...server.args]
    .flatMap((arg) => arg.slice(0, 4096).split(/[\s='"]+/))
    .flatMap((word) => [
      npm(word),
      pypi(word),
      oci(word),
      npm(/.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(word)?.[1] ?? ""),
    ])
    .filter((it) => it !== undefined);
}

export type RegistryWarning = "unlisted" | "other_version";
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
  const entry = index.servers.find((it) => it.id === own?.id);
  const reviewed =
    !entry?.versions ||
    (own?.version !== undefined && entry.versions.includes(own.version));
  const state: RegistryState = {
    // Of another version too: what was risky there is not harmless here.
    tools: entry?.tools ?? {},
    ...(entry
      ? reviewed
        ? {}
        : { warning: "other_version" }
      : { warning: "unlisted" }),
  };
  const words = mentioned(server);
  for (const { id, versions, reason } of index.revoked)
    for (const it of words) {
      if (it.id !== id) continue;
      if (!versions || (it.version && versions.includes(it.version)))
        return { ...state, revoked: `${id} is revoked: ${reason}` };
      if (!it.version)
        state.unclear = `Some versions of ${id} are revoked, and the config does not say which version it starts: ${reason}`;
    }
  return state;
}

/** What the reason of an approval says about the server. */
export const REGISTRY_WARNINGS: Record<RegistryWarning, string> = {
  unlisted: "Nobody reviewed this tool server: it is not in your registry.",
  other_version:
    "Your registry has this tool server, but nobody reviewed the version that you use, or your config does not name one.",
};
