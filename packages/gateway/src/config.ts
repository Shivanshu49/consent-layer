import { statSync, unwatchFile, watchFile } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  LimitSchema,
  type Manifest,
  type PolicySet,
  PolicySchema,
  type ProtectedPaths,
  CREDENTIAL_FILES,
  CredentialFileName,
  type CredentialKind,
  DEV_SECRETS_FLAG,
  approverSecretFile,
  auditAnchorFile,
  auditKeyFile,
  canonicalJson,
  credentialFile,
  forwarderSecretFile,
  vapidKeyFile,
  keyDirectory,
  readSecretFile,
  secretsInConfig,
  serviceSecretFile,
  sessionSecretFile,
  loadManifests,
} from "@consent-layer/core";
import { z } from "zod";

/** The Consent Layer CLIs' entry files in this checkout (rule 1c: no tool may run them). */
export const CLI_FILES = ["approve.js", "enroll.js", "passkeys.js"].map((f) =>
  fileURLToPath(new URL(`../../../apps/api/dist/${f}`, import.meta.url)),
);

/** Manifests shipped with the gateway for servers named `filesystem` and `github`. */
export const DEFAULT_MANIFESTS_DIR = fileURLToPath(
  new URL("../manifests/", import.meta.url),
);

/** The bundled defaults, overridden action by action by the user's own manifests. */
export async function loadAllManifests(
  userDir?: string,
): Promise<Map<string, Manifest>> {
  const defaults = await loadManifests(DEFAULT_MANIFESTS_DIR);
  return userDir
    ? new Map([...defaults, ...(await loadManifests(userDir))])
    : defaults;
}

const uniqueIds = <T extends { id: string }>(items: T[]) =>
  new Set(items.map((item) => item.id)).size === items.length;

// Lowercase, no underscores: exposed tool names are `<server>__<tool>`, split on the first "__".
const ServerName = z
  .string()
  .max(32)
  .regex(
    /^[a-z][a-z0-9-]*$/,
    "use lowercase letters, digits and hyphens, starting with a letter",
  );

const StdioServer = z.strictObject({
  name: ServerName,
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  /**
   * Added to the server's minimal environment. A token never goes here as text: `{ "file":
   * "github.token" }` names a chmod 600 file in the key directory (`~/.config/consent-layer`).
   */
  env: z
    .record(
      z.string(),
      z.union([z.string(), z.strictObject({ file: CredentialFileName })]),
    )
    .optional(),
});

/** No credentials yet: no headers, env or token files (PLAN.md backlog, remote server auth). */
const HttpServer = z.strictObject(
  {
    name: ServerName,
    url: z.url({ protocol: /^https?$/ }),
  },
  {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `a remote (url) server takes only "name" and "url": headers, env and credential files are not supported for remote servers yet. Use one that needs no credential, or run the server locally (command) with its token in a file ({ "file": "<name>" } in env)`
        : undefined,
  },
);

const Servers = z
  .array(z.union([StdioServer, HttpServer]))
  .refine(
    (servers) => new Set(servers.map((s) => s.name)).size === servers.length,
    "server names must be unique",
  );
export const ConfigSchema = z.strictObject({
  servers: Servers.min(1),
  /** Directory of user-local manifests, relative to this file. */
  manifests_dir: z.string().min(1).optional(),
  /** The Consent Layer API (apps/api). The service secret comes from CONSENT_SERVICE_SECRET. */
  api_url: z.url({ protocol: /^https?$/ }).default("http://127.0.0.1:3001"),
  /** Where the gateway keeps events from while the API was unreachable, relative to this file. */
  state_dir: z.string().min(1).default(".consent-layer"),
  /** `"<server>.<tool>": "<manifest action>"`, to apply a local manifest to an upstream tool. */
  aliases: z.record(z.string(), z.string()).default({}),
  /** true: every action is denied (rule 1). Applied live when the file changes. */
  kill_switch: z.boolean().default(false),
  /** Deny and delay rules (docs/policies.md). */
  policies: z
    .array(PolicySchema)
    .default([])
    .refine(uniqueIds, "policy ids must be unique"),
  /** Blast-radius limits (docs/policies.md). */
  limits: z
    .array(LimitSchema)
    .default([])
    .refine(uniqueIds, "limit ids must be unique"),
  /** Provenance tracking (docs/provenance.md). */
  provenance: z
    .strictObject({
      /** Calls after a read that stay tainted. Omit: until a new user turn. 0: copy detection only. */
      taint_calls: z.int().min(0).max(10_000).optional(),
    })
    .default({}),
});

export type ServerConfig =
  z.infer<typeof StdioServer> | z.infer<typeof HttpServer>;
export type Config = z.infer<typeof ConfigSchema> & {
  /** Directory of the config file. Relative paths and stdio servers resolve against it. */
  dir: string;
  /** With CONSENT_DEV_SECRETS_IN_ENV=1: the secrets the file holds, to warn about loudly. */
  secret_warning?: string;
};

export async function loadConfig(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
  mode: "gateway" | "hook" = "gateway",
): Promise<Config> {
  const file = resolve(path);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    // JSON.parse messages quote the file's text, which may hold tokens: never pass them on.
    const detail =
      err instanceof SyntaxError
        ? "not valid JSON"
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(`Cannot read ${file}: ${detail}`, { cause: err });
  }
  // A standalone hook starts no upstream processes.
  const schema =
    mode === "hook"
      ? ConfigSchema.extend({ servers: Servers.default([]) })
      : ConfigSchema;
  const result = schema.safeParse(raw);
  if (!result.success)
    throw new Error(`Invalid ${file}:\n${z.prettifyError(result.error)}`);

  // No secret as text: an agent that reads the config (a content search over the project) has
  // what is in it. Where, never what.
  const secrets = secretsInConfig(result.data);
  let secret_warning: string | undefined;
  if (secrets.length > 0) {
    const message = `${file} holds what looks like a secret at ${secrets.join(", ")} (values not shown). Put each in a chmod 600 file in ${keyDirectory(env)} and name it in env, e.g. "env": { "GITHUB_TOKEN": { "file": "github.token" } }; a token in args has no file form, pass it through env instead. A remote (url) server cannot take a credential yet (no headers or token files): run that server locally instead.`;
    if (env[DEV_SECRETS_FLAG] !== "1")
      throw new Error(
        `${message} (${DEV_SECRETS_FLAG}=1 starts anyway, for development only.)`,
      );
    secret_warning = `${message} Starting anyway because ${DEV_SECRETS_FLAG}=1: for development only.`;
  }
  const dir = dirname(file);
  const { manifests_dir, state_dir } = result.data;
  return {
    ...result.data,
    dir,
    ...(secret_warning ? { secret_warning } : {}),
    state_dir: resolve(dir, state_dir),
    ...(manifests_dir ? { manifests_dir: resolve(dir, manifests_dir) } : {}),
  };
}

type ConfigLog = (event: { event: string } & Record<string, unknown>) => void;

/**
 * Watches the config file and applies `kill_switch` changes live, and hands `policies`/`limits`
 * changes to `setPolicies` (the gateway uploads them as a revision for the approver). Other
 * changes need a restart and are logged as ignored. If the file becomes unreadable or invalid, the last valid config is
 * kept but the kill switch is forced on (fail closed) until the file is valid again.
 * ponytail: stat polling (~1 s latency) instead of fs.watch, which misses editors' atomic renames.
 */
export function watchKillSwitch(
  path: string,
  initial: Config,
  setKillSwitch: (on: boolean) => void,
  log: ConfigLog,
  intervalMs = 1000,
  setPolicies?: (set: PolicySet) => void,
): () => void {
  const file = resolve(path);
  const withoutLive = (config: Config) =>
    canonicalJson({
      ...config,
      kill_switch: null,
      policies: null,
      limits: null,
    });
  const rulesOf = (config: Config): PolicySet => ({
    policies: config.policies,
    limits: config.limits,
  });
  let applied = initial.kill_switch;
  let rest = withoutLive(initial);
  let rules = canonicalJson(rulesOf(initial));
  let invalid = false;
  let queue = Promise.resolve();

  const apply = (on: boolean, extra: Record<string, unknown>) => {
    if (on === applied) return;
    applied = on;
    setKillSwitch(on);
    log({ event: "kill_switch_changed", kill_switch: on, ...extra });
  };

  const check = () => {
    queue = queue.then(async () => {
      try {
        const config = await loadConfig(file);
        if (invalid) {
          invalid = false;
          log({ event: "config_valid_again", file });
        }
        apply(config.kill_switch, { source: "config" });
        const nextRules = canonicalJson(rulesOf(config));
        if (setPolicies && nextRules !== rules) {
          rules = nextRules;
          setPolicies(rulesOf(config));
          log({ event: "policies_changed", file });
        }
        const next = withoutLive(config);
        if (next !== rest) {
          rest = next;
          log({
            event: "config_change_ignored",
            file,
            message:
              "Only kill_switch, policies and limits apply live; restart the gateway for other changes.",
          });
        }
      } catch (err) {
        if (!invalid) {
          invalid = true;
          log({
            event: "config_invalid",
            level: "error",
            file,
            error:
              err instanceof Error ? err.message.slice(0, 500) : String(err),
            message:
              "Kill switch forced ON until the config file is valid again.",
          });
        }
        apply(true, { source: "invalid_config" });
      }
    });
  };

  watchFile(file, { interval: intervalMs, persistent: false }, check);
  return () => unwatchFile(file, check);
}

/**
 * A stdio server's environment with every `{ "file": name }` read from the key directory, under
 * the same rules as the keys (a regular, non-empty file nobody else can read). Never logged.
 */
export function serverEnv(
  server: ServerConfig,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Record<string, string> | undefined {
  if ("url" in server || !server.env) return undefined;
  const own = ownSecretFiles(env, home).map(({ path }) => fileId(path));
  return Object.fromEntries(
    Object.entries(server.env).map(([name, value]) => {
      if (typeof value === "string") return [name, value];
      const what = `server "${server.name}" env ${name}`;
      const path = join(keyDirectory(env, home), value.file);
      // The schema refuses their default names; this catches one moved by its variable or linked.
      const id = fileId(path);
      if (id && own.includes(id))
        throw new Error(
          `${what}: ${path} is one of Consent Layer's own keys or credentials, which no tool server gets`,
        );
      return [name, readSecretFile(what, path)];
    }),
  );
}

/** Device and inode: the same file under any name, link or letter case. */
function fileId(path: string): string | undefined {
  try {
    const { dev, ino } = statSync(path);
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
}

/**
 * The gateway must never hold the approver's secret: with it, an agent that can read the
 * gateway's environment could approve its own held actions.
 */
export function assertNoApproverSecret(env: NodeJS.ProcessEnv): void {
  if (env.CONSENT_APPROVER_SECRET !== undefined)
    throw new Error(
      "CONSENT_APPROVER_SECRET is set in the gateway's environment. Remove it: only the API reads the approver secret, from its own chmod 600 file.",
    );
}

/** Consent Layer's own keys and credentials, wherever their variables move them. */
function ownSecretFiles(env: NodeJS.ProcessEnv, home: string) {
  return [
    // Its path only: the gateway never reads it.
    { path: approverSecretFile(env, home), label: "the approver secret file" },
    { path: serviceSecretFile(env, home), label: "the gateway's secret file" },
    { path: auditKeyFile(env, home), label: "the audit key file" },
    { path: auditAnchorFile(env, home), label: "the audit checkpoint log" },
    {
      path: sessionSecretFile(env, home),
      label: "the browser session key file",
    },
    {
      path: forwarderSecretFile(env, home),
      label: "the approvals app's forwarder key file",
    },
    { path: vapidKeyFile(env, home), label: "the push notification key file" },
    // The database URLs, the Redis and Postgres passwords, the data key.
    ...Object.entries(CREDENTIAL_FILES).map(([kind, [, , label]]) => ({
      path: credentialFile(kind as CredentialKind, env, home),
      label,
    })),
  ].map((file) => ({ ...file, secret: true }));
}

/**
 * What no tool call may touch: the key directory, the config file, the state and manifests
 * directories, the keys and credentials (secret: not even a directory that holds them may be read).
 */
export function protectedPathsFor(
  config: Config,
  configFile: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  cwd: string = config.dir,
): ProtectedPaths {
  const settings = new Set([
    join(home, ".claude"),
    join(config.dir, ".claude"),
    join(cwd, ".claude"),
    ...(env.CLAUDE_PROJECT_DIR
      ? [join(env.CLAUDE_PROJECT_DIR, ".claude")]
      : []),
    ...(env.CLAUDE_CONFIG_DIR ? [resolve(env.CLAUDE_CONFIG_DIR)] : []),
  ]);
  return {
    base_dir: cwd,
    home_dir: home,
    paths: [
      // Secret: reading a directory that holds one is refused too (a search over ~ would read it).
      {
        path: keyDirectory(env, home),
        label: "Consent Layer's key directory",
        secret: true,
      },
      { path: resolve(configFile), label: "the Consent Layer config file" },
      { path: config.state_dir, label: "Consent Layer's state directory" },
      ...ownSecretFiles(env, home),
      ...(config.manifests_dir
        ? [{ path: config.manifests_dir, label: "your Action Manifests" }]
        : []),
      ...[...settings].flatMap((dir) =>
        ["settings.json", "settings.local.json"].map((name) => ({
          path: join(dir, name),
          label: "the Claude Code hook settings",
        })),
      ),
      {
        path: join(import.meta.dirname, "../dist"),
        label: "the Consent Layer hook",
      },
      {
        path: join(import.meta.dirname, "../../core/dist"),
        label: "the Consent Layer rules",
      },
    ],
    cli_files: CLI_FILES,
  };
}
