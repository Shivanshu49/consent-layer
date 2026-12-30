/**
 * `pnpm consent:doctor`: checks the recommended setup (docs/THREAT_MODEL.md#recommended-setup) and
 * says what is off. It reads file modes and owners, the names in `.env` and the server commands in
 * `consent.config.json`, and compares approver.pub with approver.key (it reads no other key); it
 * never prints a key, or a value from `.env`.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  CREDENTIAL_FILES,
  CredentialFileName,
  type CredentialKind,
  approverPublicKey,
  approverPublicKeyFile,
  approverSecretFile,
  auditAnchorFile,
  auditKeyFile,
  consentCommand,
  credentialFile,
  forwarderSecretFile,
  vapidKeyFile,
  forTerminal,
  isEntry,
  keyDirectory,
  looksSecret,
  parseKey,
  projectDirectory,
  readSecretFile,
  secretsInConfig,
  serviceSecretFile,
  sessionSecretFile,
} from "@consent-layer/core";
import { z } from "zod";
import { loadChat } from "./chat-config.js";
import { loadSso } from "./sso-config.js";

export interface Finding {
  level: "ok" | "warn" | "info";
  text: string;
}

export interface DoctorInput {
  env: NodeJS.ProcessEnv;
  home: string;
  /** The project: where `.env` and (by default) `consent.config.json` are. None: neither is read. */
  cwd: string | undefined;
  /** `--config <path>`. */
  config?: string;
  /** Who you are (process.getuid()). */
  uid: number;
  /** Your user name, so `sudo -u <you>` does not count as another user. */
  user: string;
}

/** Optional files: missing is fine (one database role does both; compose-only passwords). */
const OPTIONAL = new Set<CredentialKind>([
  "migration_database_url",
  "postgres_password",
  "postgres_app_password",
]);

/** Commands that start a server as another user or in a container. */
const AS_USER = new Set(["sudo", "doas", "runuser", "su"]);
const CONTAINERS = new Set(["docker", "podman", "nerdctl"]);

const ServersSchema = z.object({
  servers: z.array(
    z.union([
      z.object({
        name: z.string(),
        command: z.string(),
        args: z.array(z.string()).default([]),
        env: z.record(z.string(), z.unknown()).optional(),
      }),
      z.object({
        name: z.string(),
        url: z.string(),
        headers: z.record(z.string(), z.unknown()).optional(),
      }),
    ]),
  ),
});

const mode = (m: number) => (m & 0o777).toString(8).padStart(3, "0");
/** A remote server's host only: its URL may carry a token. */
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "not a URL";
  }
};

function stat(path: string) {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

function isBlank(path: string): boolean {
  try {
    return readFileSync(path, "utf8").trim() === "";
  } catch {
    return false;
  }
}

/** A file or directory that should be yours alone: `want` is 700 for a directory, 600 for a file. */
function checkPrivate(
  label: string,
  path: string,
  {
    uid,
    dir,
    optional,
    ifMissing,
    mayBeEmpty,
    readBlank,
  }: {
    uid: number;
    dir: boolean;
    optional?: boolean;
    ifMissing?: string;
    mayBeEmpty?: boolean;
    /** Read it to see whether it is only whitespace (doctor reads the approver files anyway). */
    readBlank?: boolean;
  },
): Finding {
  const s = stat(path);
  const where = `${label} ${path}`;
  if (!s)
    return optional
      ? { level: "info", text: `${where}: not there (optional)` }
      : {
          level: "warn",
          text: `${where}: missing${ifMissing ? `. ${ifMissing}` : ""}`,
        };
  if (dir ? !s.isDirectory() : !s.isFile())
    return {
      level: "warn",
      text: `${where}: not a ${dir ? "directory" : "regular file"}`,
    };
  const fix = `chmod ${dir ? "700" : "600"} ${path}`;
  if (s.uid !== uid)
    return {
      level: "warn",
      text: `${where}: owned by uid ${s.uid}, not you (uid ${uid}): chown it to yourself, then ${fix}`,
    };
  if ((s.mode & 0o077) !== 0)
    return {
      level: "warn",
      text: `${where}: other users can reach it (mode ${mode(s.mode)}): ${fix}`,
    };
  // By size, not read: no key or credential is this short, only a file left empty (or a line break).
  if (!dir && !mayBeEmpty && (s.size <= 2 || (readBlank && isBlank(path))))
    return {
      level: "warn",
      text: `${where}: empty${ifMissing ? `. ${ifMissing}` : ""}`,
    };
  return { level: "ok", text: `${where}: mode ${mode(s.mode)}, yours` };
}

/** `KEY=value` lines of a dotenv file, `export` and quotes allowed. */
export function dotenv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(
      line,
    );
    if (!m) continue;
    out.set(m[1]!, m[2]!.trim().replace(/^(['"])(.*)\1$/, "$2"));
  }
  return out;
}

/** Names an agent reading `.env` must not find a value for (they belong in chmod 600 files). */
const SECRET_NAMES = new Set([
  "DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "POSTGRES_PASSWORD",
  "CONSENT_DB_APP_PASSWORD",
  "REDIS_PASSWORD",
  "CONSENT_DATA_KEY",
  "CONSENT_SERVICE_SECRET",
  "CONSENT_APPROVER_SECRET",
  "CONSENT_AUDIT_KEY",
  "CONSENT_SESSION_SECRET",
  "BETTER_AUTH_SECRET",
]);
const hasUrlPassword = (value: string) =>
  /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]+@/i.test(value);
const looksLikeKey = (value: string) => /^[A-Za-z0-9+/]{43}=$/.test(value);

function checkDotenv(path: string): Finding[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [{ level: "info", text: `.env ${path}: not there` }];
  }
  const vars = dotenv(text);
  const bad = [...vars]
    .filter(
      ([name, value]) =>
        value !== "" &&
        (SECRET_NAMES.has(name) ||
          looksSecret(name) ||
          hasUrlPassword(value) ||
          looksLikeKey(value)),
    )
    .map(([name]) => name);
  const findings: Finding[] = bad.length
    ? [
        {
          level: "warn",
          text: `.env ${path}: holds what looks like a secret in ${bad.join(", ")} (values not shown). An agent that can read the repo can read it: move each to its chmod 600 file in ~/.config/consent-layer (docs/api.md, "Credentials, kept the same way")`,
        },
      ]
    : [
        {
          level: "ok",
          text: `.env ${path}: names, ports and origins only`,
        },
      ];
  if (vars.get("CONSENT_DEV_SECRETS_IN_ENV") === "1")
    findings.push({
      level: "warn",
      text: `.env ${path}: CONSENT_DEV_SECRETS_IN_ENV=1 lets secrets come from the environment: for development only`,
    });
  return findings;
}

const SETUP = `Run ${consentCommand("setup")}.`;

/** Names `.env` (or the environment) must set, and who reads them. */
const NEEDED = [
  ["REDIS_URL", "the API"],
  [
    "CONSENT_DB_APP_USER",
    `${consentCommand("up")} and ${consentCommand("setup")}`,
  ],
  [
    "CONSENT_WEB_ORIGINS",
    "the API, the approvals app and the consent:* commands",
  ],
] as const;

function checkRedis(input: DoctorInput, dotenvUrl: string | undefined) {
  const findings: Finding[] = [];
  const url = input.env.REDIS_URL ?? dotenvUrl;
  if (url && hasUrlPassword(url))
    findings.push({
      level: "warn",
      text: "REDIS_URL has a password in it, where an agent may read it: put it in redis.password and leave it out of REDIS_URL",
    });
  // Its mode and owner are checked with the other credential files; here, that it is set.
  let file: string;
  try {
    file = credentialFile("redis_password", input.env, input.home);
  } catch {
    return findings; // said with the other credential files
  }
  const s = stat(file);
  if (!s || !s.isFile() || s.size === 0)
    findings.push({
      level: "warn",
      text: `Redis password ${file}: ${s ? "empty" : "missing"}. Without one any local process can change the timers that release held actions: ${s ? `(umask 077; openssl rand -hex 32 > ${file})` : SETUP}`,
    });
  else findings.push({ level: "ok", text: `Redis password ${file}: set` });
  return findings;
}

/** Who a stdio server runs as, from its command: another user, a container, or you. */
function runsAs(
  command: string,
  args: string[],
  user: string,
): "other user" | "container" | "you" {
  const cmd = basename(command);
  if (CONTAINERS.has(cmd) && args.some((a) => a === "run" || a === "exec"))
    return "container";
  if (AS_USER.has(cmd)) {
    const i = args.findIndex((a) => a === "-u" || a === "--user");
    const named =
      i >= 0
        ? args[i + 1]
        : (args.find((a) => a.startsWith("--user="))?.slice(7) ??
          (cmd === "su" ? args.find((a) => !a.startsWith("-")) : undefined));
    if (named && named !== user && named !== "root") return "other user";
  }
  if (
    cmd === "systemd-run" &&
    args.some((a) => /^--uid=|^-p\s*User=|^--property=User=/.test(a))
  )
    return "other user";
  return "you";
}

function checkServers(input: DoctorInput, keyDir: string): Finding[] {
  if (input.cwd === undefined && !input.config) return [];
  const path = resolve(input.cwd ?? "", input.config ?? "consent.config.json");
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    // Not asked for by --config, and no gateway has kept its state here: nothing to check yet.
    const none =
      !input.config &&
      !stat(join(dirname(path), ".consent-layer", "gateway-id"));
    return [
      none
        ? {
            level: "info",
            text: `consent.config.json ${path}: not there, and no gateway has run here yet; the tool servers are checked once you set one up (pass --config <path> if it is elsewhere)`,
          }
        : {
            level: "warn",
            text: `consent.config.json ${path}: not found (pass --config <path>), so the tool servers were not checked`,
          },
    ];
  }
  const findings: Finding[] = [];
  const inKeyDir = relative(keyDir, path);
  if (!inKeyDir.startsWith("..") && inKeyDir !== path)
    findings.push({
      level: "warn",
      text: `consent.config.json ${path}: inside the key directory. Relative paths and the servers' working directory resolve against its folder, which agents may not touch: keep it next to your project`,
    });
  let parsed: z.infer<typeof ServersSchema>;
  try {
    const json: unknown = JSON.parse(raw);
    // The gateway refuses to start with any of these; say where they are, never what.
    const secrets = secretsInConfig(json);
    findings.push(
      secrets.length
        ? {
            level: "warn",
            text: `consent.config.json ${path}: holds what looks like a secret at ${secrets.join(", ")} (values not shown). Put each in a chmod 600 file in ${join(keyDir, "tools")} and name it: "env": { "GITHUB_TOKEN": { "file": "github.token" } }`,
          }
        : {
            level: "ok",
            text: `consent.config.json ${path}: no secrets as text`,
          },
    );
    parsed = ServersSchema.parse(json);
  } catch {
    findings.push({
      level: "warn",
      text: `consent.config.json ${path}: not a valid config, so the tool servers were not checked`,
    });
    return findings;
  }
  for (const server of parsed.servers) {
    if ("url" in server) {
      findings.push({
        level: "info",
        text: `server "${server.name}": remote (${hostOf(server.url)}); it runs wherever it is hosted`,
      });
    }
    const values = "url" in server ? server.headers : server.env;
    for (const [name, value] of Object.entries(values ?? {})) {
      if (!value || typeof value !== "object" || !("file" in value)) continue;
      const file = CredentialFileName.safeParse(value.file);
      if (!file.success)
        findings.push({
          level: "warn",
          text: `server "${server.name}" ${name}: the gateway refuses this file name (${file.error.issues[0]?.message ?? "not valid"})`,
        });
      else
        findings.push(
          checkPrivate(
            `server "${server.name}" ${name}`,
            join(keyDir, "tools", file.data),
            { uid: input.uid, dir: false },
          ),
        );
    }
    if ("url" in server) continue;
    const as = runsAs(server.command, server.args, input.user);
    findings.push(
      as === "you"
        ? {
            level: "warn",
            text: `server "${server.name}" (${server.command}) runs as you: a command you approve, or a hostile tool, can read your keys. Start it as another user (sudo -n -u agent -- ...) or in a container (docker run --rm -i ...)`,
          }
        : {
            level: "ok",
            text: `server "${server.name}": runs as ${as === "container" ? "a container" : "another user"}`,
          },
    );
  }
  return findings;
}

/**
 * approver.pub must be approver.key's public half: the API takes approvals from whoever holds the
 * key it names. Says nothing about a file that cannot be read: checkPrivate has.
 */
function checkApproverPair(
  env: NodeJS.ProcessEnv,
  home: string,
  uid: number,
): Finding[] {
  let pub: string;
  let texts: [string, string];
  try {
    pub = approverPublicKeyFile(env, home);
    texts = [
      readSecretFile("approver.key", approverSecretFile(env, home), uid),
      readSecretFile("approver.pub", pub, uid),
    ];
  } catch {
    return [];
  }
  const keys: Buffer[] = [];
  for (const [i, name] of ["approver.key", "approver.pub"].entries())
    try {
      keys.push(parseKey(name, texts[i]));
    } catch {
      return [
        {
          level: "warn",
          text: `${name} is not a valid key. Replace it: ${consentCommand("setup --rotate")} ${name}`,
        },
      ];
    }
  return approverPublicKey(keys[0]!).equals(keys[1]!)
    ? [
        {
          level: "ok",
          text: `approver public key ${pub}: matches approver.key`,
        },
      ]
    : [
        {
          level: "warn",
          text: `approver public key ${pub} does not match approver.key: the API would refuse your approvals and take another key's. If you did not change either file, find out who did. To rebuild it from approver.key: ${consentCommand("setup --rotate approver.pub")}`,
        },
      ];
}

/** Every check of the recommended setup, in the order they are printed. */
export function doctor(input: DoctorInput): Finding[] {
  const { env, home, uid } = input;
  const keyDir = keyDirectory(env, home);
  const findings: Finding[] = [
    checkPrivate("home directory", home, { uid, dir: true }),
    checkPrivate("key directory", keyDir, { uid, dir: true, ifMissing: SETUP }),
  ];
  type Locate = (env: NodeJS.ProcessEnv, home: string) => string;
  const files: [string, Locate, boolean][] = [
    ["approver key", approverSecretFile, false],
    ["approver public key", approverPublicKeyFile, false],
    ["gateway key", serviceSecretFile, false],
    ["audit key", auditKeyFile, false],
    ["session key", sessionSecretFile, false],
    ["forwarder key", forwarderSecretFile, false],
    ["vapid key", vapidKeyFile, false],
    ["audit checkpoint log", auditAnchorFile, true],
    ...Object.entries(CREDENTIAL_FILES).map(
      ([kind, [, , label]]): [string, Locate, boolean] => [
        label.replace(/^the /, ""),
        (e, h) => credentialFile(kind as CredentialKind, e, h),
        OPTIONAL.has(kind as CredentialKind),
      ],
    ),
  ];
  for (const [label, locate, optional] of files) {
    let path: string;
    try {
      path = locate(env, home);
    } catch (err) {
      findings.push({
        level: "warn",
        text: `${label}: ${(err as Error).message}`,
      });
      continue;
    }
    const found = checkPrivate(label, path, {
      uid,
      dir: false,
      optional,
      ifMissing: SETUP,
      mayBeEmpty: locate === auditAnchorFile,
      readBlank: label.startsWith("approver "),
    });
    // A missing Redis password is said once, below, with why it matters.
    if (label === "Redis password file" && !stat(path)) continue;
    findings.push(found);
  }
  findings.push(...checkApproverPair(env, home, uid));
  for (const [load, text] of [
    [loadChat, "chat bots: chat.json is right"],
    [loadSso, "sign-in with your provider: sso.json is right"],
  ] as const)
    try {
      if (load(env, home)) findings.push({ level: "ok", text });
    } catch (err) {
      findings.push({ level: "warn", text: (err as Error).message });
    }
  for (const [file, what] of [
    ...["postgres.password", "postgres-app.password"].map((name) => [
      `${name}.next`,
      `The rotation of ${name}`,
    ]),
    ["delete-data.json", "delete-data"],
  ] as [string, string][])
    if (stat(join(keyDir, file)))
      findings.push({
        level: "warn",
        text: `${what} did not finish (${join(keyDir, file)}). Finish it: ${consentCommand("up", { packaged: true, env, home })}`,
      });
  let vars = new Map<string, string>();
  if (input.cwd !== undefined) {
    const dotenvPath = join(input.cwd, ".env");
    findings.push(...checkDotenv(dotenvPath));
    try {
      vars = dotenv(readFileSync(dotenvPath, "utf8"));
    } catch {
      // no .env
    }
    for (const [name, readers] of NEEDED)
      if (!env[name] && !vars.get(name))
        findings.push({
          level: "warn",
          text: `.env ${dotenvPath}: no ${name}; ${readers} read it. Copy its line from .env.example.`,
        });
  }
  findings.push(...checkRedis(input, vars.get("REDIS_URL")));
  findings.push(...checkServers(input, keyDir));
  return findings;
}

const LABEL = { ok: "ok   ", warn: "WARN ", info: "info " } as const;

/** The report, one safe line per finding, and how many warnings there were. */
export function report(findings: Finding[]): {
  lines: string[];
  warnings: number;
} {
  const warnings = findings.filter((f) => f.level === "warn").length;
  return {
    lines: [
      "Consent Layer doctor: the recommended setup (docs/THREAT_MODEL.md#recommended-setup)",
      ...findings.map((f) => `  ${LABEL[f.level]} ${forTerminal(f.text, 600)}`),
      warnings
        ? `${warnings} warning(s). Each says what to change.`
        : "No warnings.",
    ],
    warnings,
  };
}

/** The terminal command, with its arguments. */
export function main(args: string[]): void {
  const at = args.indexOf("--config");
  const config = at >= 0 ? args[at + 1] : undefined;
  if (args.length > 0 && !(at === 0 && config && args.length === 2)) {
    console.error(
      `Usage: ${consentCommand("doctor")} [--config <path to consent.config.json>]`,
    );
    process.exitCode = 2;
  } else {
    const { lines, warnings } = report(
      doctor({
        env: process.env,
        home: homedir(),
        cwd: projectDirectory(),
        ...(config ? { config } : {}),
        uid: process.getuid?.() ?? -1,
        user: userInfo().username,
      }),
    );
    for (const line of lines) console.log(line);
    process.exitCode = warnings ? 1 : 0;
  }
}

if (isEntry(import.meta.url)) main(process.argv.slice(2));
