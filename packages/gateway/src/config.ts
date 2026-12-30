import { existsSync, lstatSync, unwatchFile, watchFile } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  GatewayConfigSchema as ConfigSchema,
  HookConfigSchema,
  type OwnManifests,
  BUNDLED_MANIFESTS,
  type PolicySet,
  type ProtectedPaths,
  CREDENTIAL_FILES,
  type CredentialKind,
  DEV_SECRETS_FLAG,
  approverPublicKeyFile,
  approverSecretFile,
  auditAnchorFile,
  auditKeyFile,
  canonicalJson,
  credentialFile,
  fileId,
  forwarderSecretFile,
  vapidKeyFile,
  keyDirectory,
  readBoundedAsync,
  readSecretFile,
  secretsInConfig,
  serviceSecretFile,
  sessionSecretFile,
  loadManifests,
  shellPath,
  toolKeyDirectory,
} from "@consent-layer/core";
import { z } from "zod";

/** The Consent Layer CLIs' entry files in this checkout (rule 1c: no tool may run them). */
export const CLI_FILES = [
  "approve.js",
  "enroll.js",
  "passkeys.js",
  "consent-setup.js",
  // It gives the role in database.url access to the database.
  "consent-migrate.js",
  // consent-setup.js's old name: a build leaves the old file in dist, and it still runs.
  "setup.js",
]
  .map((f) => `apps/api/dist/${f}`)
  // The npm package's command.
  .concat("packages/cli/dist/consent-layer.mjs")
  .map((f) => fileURLToPath(new URL(`../../../${f}`, import.meta.url)));

/**
 * The user's own manifests and aliases, as they are uploaded with the rules. Absent if the config
 * names none: then the gateway has nothing to say about the ones that another gateway uploaded.
 */
export async function loadOwnManifests({
  manifests_dir,
  aliases,
}: Pick<Config, "manifests_dir" | "aliases">): Promise<OwnManifests> {
  const manifests = manifests_dir
    ? [...(await loadManifests(manifests_dir)).values()]
    : undefined;
  // A typo here would silently drop a manifest that may have declared a higher risk.
  for (const [from, to] of Object.entries(aliases))
    if (!BUNDLED_MANIFESTS.has(to) && !manifests?.some((m) => m.action === to))
      throw new Error(`Alias "${from}" -> "${to}": no manifest "${to}"`);
  return {
    ...(manifests ? { manifests } : {}),
    ...(manifests || Object.keys(aliases).length > 0 ? { aliases } : {}),
  };
}

export { ConfigSchema };
export type ServerConfig = z.infer<typeof ConfigSchema>["servers"][number];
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
    raw = JSON.parse(await readBoundedAsync(file));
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
  const schema = mode === "hook" ? HookConfigSchema : ConfigSchema;
  const result = schema.safeParse(raw);
  if (!result.success)
    throw new Error(`Invalid ${file}:\n${z.prettifyError(result.error)}`);

  // No secret as text: an agent that reads the config (a content search over the project) has
  // what is in it. Where, never what.
  const secrets = secretsInConfig(result.data);
  let secret_warning: string | undefined;
  if (secrets.length > 0) {
    const message = `${file} holds what looks like a secret at ${secrets.join(", ")} (values not shown). Put each in a chmod 600 file in ${toolKeyDirectory(env)} and name it in env, e.g. "env": { "GITHUB_TOKEN": { "file": "github.token" } }; a token in args has no file form, pass it through env instead. A remote (url) server takes it in a header: "headers": { "Authorization": { "file": "docs.token", "prefix": "Bearer " } }.`;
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
  let again: NodeJS.Timeout | undefined;
  let stopped = false;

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
        // The file itself can be fine, for example after a time without free files.
        clearTimeout(again);
        if (!stopped) again = setTimeout(check, intervalMs).unref();
      }
    });
  };

  watchFile(file, { interval: intervalMs, persistent: false }, check);
  return () => {
    stopped = true;
    clearTimeout(again);
    unwatchFile(file, check);
  };
}

/**
 * A token of a tool server, from its file in toolKeyDirectory, under the same rules as the keys (a
 * regular, non-empty file nobody else can read). Never logged.
 */
function toolToken(
  what: string,
  name: string,
  env: NodeJS.ProcessEnv,
  home: string,
): string {
  const dir = toolKeyDirectory(env, home);
  const path = join(dir, name);
  const before = join(keyDirectory(env, home), name);
  if (!existsSync(path) && existsSync(before))
    throw new Error(
      `${what}: ${before} has to be in ${dir} now. Move it: mkdir -p -m 700 ${shellPath(dir, home)} && mv ${shellPath(before, home)} ${shellPath(dir, home)}/`,
    );
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error(`${what}: ${dir} is a link. Use a real directory.`);
  // The schema refuses their default names; this catches one moved by its variable or linked.
  const id = fileId(path);
  if (id && ownSecretFiles(env, home).some((own) => fileId(own.path) === id))
    throw new Error(
      `${what}: ${path} is one of Consent Layer's own keys or credentials, which no tool server gets`,
    );
  return readSecretFile(what, path);
}

/** A stdio server's environment with every `{ "file": name }` read. */
export function serverEnv(
  server: ServerConfig,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Record<string, string> | undefined {
  if ("url" in server || !server.env) return undefined;
  return Object.fromEntries(
    Object.entries(server.env).map(([name, value]) => [
      name,
      typeof value === "string"
        ? value
        : toolToken(
            `server "${server.name}" env ${name}`,
            value.file,
            env,
            home,
          ),
    ]),
  );
}

/** A remote server's headers, the same way. */
export function serverHeaders(
  server: ServerConfig,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Record<string, string> | undefined {
  if (!("url" in server) || !server.headers) return undefined;
  return Object.fromEntries(
    Object.entries(server.headers).map(([name, value]) => {
      if (typeof value === "string") return [name, value];
      const what = `server "${server.name}" header ${name}`;
      const token = toolToken(what, value.file, env, home);
      // Said here by its name: fetch would quote the value in its error.
      if (!/^[\x20-\x7e]+$/.test(token))
        throw new Error(`${what}: ${value.file} is not a token on one line`);
      return [name, `${value.prefix ?? ""}${token}`];
    }),
  );
}

/** The tokens from files that a tool server gets. */
export const serverSecrets = (
  server: ServerConfig,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] =>
  Object.values(("url" in server ? server.headers : server.env) ?? {}).flatMap(
    (value) =>
      typeof value === "string"
        ? []
        : [toolToken(`server "${server.name}"`, value.file, env, home)],
  );

/**
 * The gateway must never hold the approver's secret: with it, an agent that can read the
 * gateway's environment could approve its own held actions.
 */
export function assertNoApproverSecret(env: NodeJS.ProcessEnv): void {
  if (env.CONSENT_APPROVER_SECRET !== undefined)
    throw new Error(
      "CONSENT_APPROVER_SECRET is set in the gateway's environment. Remove it: only your own terminal commands read the approver secret, from its own chmod 600 file.",
    );
}

/** Consent Layer's own keys and credentials, wherever their variables move them. */
function ownSecretFiles(env: NodeJS.ProcessEnv, home: string) {
  return [
    // Its path only: the gateway never reads it.
    { path: approverSecretFile(env, home), label: "the approver secret file" },
    {
      path: approverPublicKeyFile(env, home),
      label: "the approver public key file",
    },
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

/** The installer and protected path checks must agree on which files launch a gateway. */
export function mcpClientFiles(
  env: NodeJS.ProcessEnv,
  home: string,
  cwd: string,
) {
  const support =
    env.APPDATA && isAbsolute(env.APPDATA)
      ? env.APPDATA
      : join(home, "Library", "Application Support");
  return [
    {
      name: "Claude Desktop",
      path: join(support, "Claude", "claude_desktop_config.json"),
      cwd: home,
    },
    { name: "Cursor", path: join(home, ".cursor", "mcp.json"), cwd: home },
    ...(cwd === home
      ? []
      : [
          {
            name: "Cursor project",
            path: join(cwd, ".cursor", "mcp.json"),
            cwd,
          },
        ]),
    // The Linux app (modelcontextprotocol.io, "Connect to local MCP servers").
    ...(env.APPDATA && isAbsolute(env.APPDATA)
      ? []
      : [
          {
            name: "Claude Desktop",
            path: join(
              env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
                ? env.XDG_CONFIG_HOME
                : join(home, ".config"),
              "Claude",
              "claude_desktop_config.json",
            ),
            cwd: home,
          },
        ]),
  ];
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
      ...mcpClientFiles(env, home, cwd).map(({ name, path }) => ({
        path,
        label: `the ${name} MCP settings`,
      })),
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
