import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  statSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  ABORTED_EXIT,
  PromptAborted,
  auditAnchorFile,
  forTerminal,
  GatewayConfigSchema,
  keyDirectory,
  looksLikeCredential,
  parseWebOrigins,
  readKeyFile,
  secretsInConfig,
  serviceSecretFile,
  consentCommand,
  installedCommand,
} from "@consent-layer/core";
import { httpConsentApi, mcpClientFiles } from "@consent-layer/gateway";
import { z } from "zod";
import {
  applyChanges,
  checkUnchanged,
  InstallerError,
  snapshot,
} from "./files.js";

export interface Terminal {
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  assets: string;
  interactive: boolean;
  print(line: string): void;
  ask(question: string): Promise<string>;
}

const Command = z.tuple([z.enum(["init", "uninstall"])]);
const text = z.string().refine((s) => !s.includes("\0") && !s.includes("${"));
const Server = z.union([
  z.strictObject({
    command: text.refine((s) => !!s.trim() && !looksLikeCredential(s)),
    args: z.array(text).optional(),
    env: z
      .record(
        z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
        text.refine((s) => s === s.trim()),
      )
      .optional(),
  }),
  z.strictObject({
    url: text
      .pipe(z.url({ protocol: /^https?$/ }))
      .refine((url) => !new URL(url).username),
    headers: z.record(z.string(), text).optional(),
  }),
]);
const Client = z.looseObject({
  mcpServers: z.record(z.string(), Server).optional(),
});
export const hash = (bytes: string | Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const Receipt = z.strictObject({
  version: z.literal(1),
  original: digest,
  installed: digest,
  mode: z.int().min(0).max(0o777),
});
const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value, null, 2) + "\n");
export const exists = (path: string) =>
  !!lstatSync(path, { throwIfNoEntry: false });
export const write = (path: string, body: string | Buffer) =>
  writeFileSync(path, body, { mode: 0o600, flag: "wx", flush: true });

/** `init` runs from npx too, before anything is at the installed path. */
const startCommand = () =>
  existsSync(installedCommand())
    ? consentCommand("up")
    : "npx consent-layer up (in a checkout: pnpm consent:setup, then start the API)";

export function privateDirectory(path: string) {
  const stat = lstatSync(path);
  if (
    !stat.isDirectory() ||
    (process.getuid && stat.uid !== process.getuid()) ||
    (process.platform !== "win32" && stat.mode & 0o077)
  )
    throw new InstallerError(
      `Use a private key directory that you own (chmod 700). It is made by ${startCommand()}.`,
    );
}

export function json(bytes: Buffer): unknown {
  // Object schemas can drop this key. Never silently lose a server, setting or variable.
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    (key, value: unknown) => {
      if (key === "__proto__") throw new Error("Unsupported JSON key");
      return value;
    },
  );
}

/** The client supplies strings only. Never let it select an existing file in the key directory. */
function convert(bytes: Buffer, name: string) {
  const client = Client.parse(json(bytes));
  const entries = Object.entries(client.mcpServers ?? {});
  if (!entries.length) return;
  const credentials = new Map<string, string>();
  const servers = entries.map(([id, server]) => {
    if (
      id === "consent-layer" ||
      id === "consent-layer-project" ||
      looksLikeCredential(id)
    )
      throw new InstallerError(
        `Check the existing Consent Layer entry or server name in ${name}.`,
      );
    const field = "url" in server ? "headers" : "env";
    const values = "url" in server ? server.headers : server.env;
    if (!values) return { name: id, ...server };
    const moved = Object.fromEntries<
      string | { file: string; prefix?: string }
    >(
      Object.entries(values).map(([key, value]) => {
        if (!value) return [key, ""] as const;
        const file = `mcp-${randomUUID()}`;
        // Only the scheme of "Bearer <token>" may be read. Anything else can hold a secret.
        const prefix =
          field === "headers" &&
          /^(?:Bearer|Basic|Token) (?=[^ ]+$)/i.exec(value)?.[0];
        credentials.set(file, prefix ? value.slice(prefix.length) : value);
        return [key, prefix ? { file, prefix } : { file }] as const;
      }),
    );
    return { name: id, ...server, [field]: moved };
  });
  const config = GatewayConfigSchema.parse({ servers });
  if (secretsInConfig(config).length)
    throw new InstallerError(
      `Move credentials in ${name} arguments or URLs to the server's environment or headers.`,
    );
  return { client, servers: config.servers, credentials };
}

function discover(io: Terminal, removing: boolean) {
  const { home, env, cwd } = io;
  const keys = keyDirectory(env, home);
  const root = join(keys, "clients");
  if (exists(keys)) privateDirectory(keys);
  if (exists(root)) privateDirectory(root);
  const changes = [];
  let alreadyInstalled = false;
  for (const { name, path, cwd: work } of mcpClientFiles(env, home, cwd)) {
    const dir = join(root, hash(path));
    const saved = exists(dir);
    if (!saved && !exists(path)) continue;
    if (saved && !exists(path))
      throw new InstallerError(
        `The ${name} file is missing. Check the backup in ${dir}.`,
      );
    if (lstatSync(dirname(path)).isSymbolicLink())
      throw new InstallerError(
        `Use a real directory for ${name}. Remove the link first.`,
      );
    const before = snapshot(path);
    const alias = work === home ? "consent-layer" : "consent-layer-project";
    if (removing && !saved) {
      // The user may have moved the key directory. Never take a backup path from client JSON.
      const current = z
        .looseObject({
          mcpServers: z.record(z.string(), z.unknown()).optional(),
        })
        .parse(json(before.bytes));
      if (Object.hasOwn(current.mcpServers ?? {}, alias))
        throw new InstallerError(
          `Cannot find the ${name} backup. Check the key directory before restoring ${path}.`,
        );
      continue;
    }
    let original = before;
    let installed = false;
    let mode = before.mode;
    if (saved) {
      privateDirectory(dir);
      const receipt = Receipt.parse(
        json(snapshot(join(dir, "receipt.json")).bytes),
      );
      original = snapshot(join(dir, "original"));
      if (hash(original.bytes) !== receipt.original)
        throw new InstallerError(`The ${name} backup changed. Check ${dir}.`);
      installed = hash(before.bytes) === receipt.installed;
      alreadyInstalled ||= installed;
      if (!installed && !before.bytes.equals(original.bytes))
        throw new InstallerError(
          `The ${name} settings changed. Compare ${path} with the backup in ${dir}.`,
        );
      mode = receipt.mode;
    }
    if (installed !== removing) continue;
    let source;
    try {
      source = convert(original.bytes, name);
    } catch (error) {
      if (error instanceof InstallerError) throw error;
      throw new InstallerError(
        `Cannot import ${name}. Check the JSON, server names and supported fields in ${path}.`,
      );
    }
    if (!source) continue;
    const gateway = join(dir, "dist", "gateway.mjs");
    const config = join(dir, "consent.config.json");
    const launch = {
      command: process.execPath,
      args: [gateway, "--config", config, "--cwd", work],
      env: {
        XDG_CONFIG_HOME: dirname(keys),
        ...(removing
          ? {}
          : {
              ...movedFiles(env),
              CONSENT_SERVICE_SECRET_FILE: serviceSecretFile(env, home),
            }),
      },
    };
    const after = removing
      ? original.bytes
      : encode({ ...source.client, mcpServers: { [alias]: launch } });
    changes.push({
      name,
      alias,
      dir,
      before,
      original,
      after,
      mode: removing ? mode : 0o600,
      saved,
      launch,
      ...source,
    });
  }
  return { changes, root, keys, alreadyInstalled };
}

const LocalApi = z
  .string()
  .regex(/^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/?$/)
  .pipe(z.url())
  .refine((url) => new URL(url).port !== "0");

function approvalsUrl(env: NodeJS.ProcessEnv) {
  try {
    return parseWebOrigins(env.CONSENT_WEB_ORIGINS).webOrigins[0]!;
  } catch {
    throw new InstallerError(
      "Check CONSENT_WEB_ORIGINS. Use the same origin as the approvals app.",
    );
  }
}

export async function preflight({ env, home }: Terminal) {
  // First, so that what is wrong with a key file's variable is said by its name.
  movedFiles(env);
  const url = LocalApi.safeParse(
    env.CONSENT_API_URL ?? `http://127.0.0.1:${env.API_PORT ?? "3001"}`,
  );
  if (!url.success)
    throw new InstallerError("Use http://127.0.0.1:<port> for the API.");
  const origin = approvalsUrl(env);
  try {
    const secret = readKeyFile("service.key", serviceSecretFile(env, home));
    const { policies, limits } = await httpConsentApi({
      url: url.data,
      secret,
    }).effectivePolicies();
    return { origin, settings: { api_url: url.data, policies, limits } };
  } catch {
    throw new InstallerError(
      `Cannot read the active rules. Start Consent Layer first: ${startCommand()}`,
    );
  }
}

/** What `stage` needs of one client file's change. */
interface Staged {
  before: { bytes: Buffer; mode: number };
  after: Buffer;
  servers: unknown[];
  credentials: Map<string, string>;
  dir: string;
  saved: boolean;
}

/**
 * Every CONSENT_*_FILE that is set, so the gateway protects a key or credential where it was moved.
 * Each must name an existing file: a value pasted there by mistake is refused, never shown or saved.
 * Only the audit checkpoint log may not exist yet (the API creates it): it is protected already.
 */
export function movedFiles(env: NodeJS.ProcessEnv) {
  const set = Object.entries(env).filter(([name]) =>
    /^CONSENT_[A-Z_]+_FILE$/.test(name),
  ) as [string, string][];
  for (const [name, path] of set) {
    let usable = false;
    try {
      const found = statSync(path, { throwIfNoEntry: false });
      usable = found
        ? isAbsolute(path) && found.isFile()
        : name === "CONSENT_AUDIT_ANCHOR_FILE" && auditAnchorFile(env) === path;
    } catch {
      // Too long for a file name, or refused as a path: said below by the variable's name.
    }
    if (!usable)
      throw new InstallerError(
        `Check ${name}. Set it to the absolute path of an existing file, or unset it.`,
      );
  }
  return Object.fromEntries(set);
}

/** Publish a complete private backup and runtime before replacing any client file. */
export function stage(
  { root, keys, changes }: { root: string; keys: string; changes: Staged[] },
  assets: string,
  settings: Awaited<ReturnType<typeof preflight>>["settings"],
  program: "gateway.mjs" | "claude-code.mjs" = "gateway.mjs",
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  privateDirectory(keys);
  privateDirectory(root);
  for (const { before, after, servers, credentials, dir, saved } of changes) {
    const temp = mkdtempSync(join(root, ".install-"));
    try {
      mkdirSync(join(temp, "dist"));
      copyFileSync(join(assets, program), join(temp, "dist", program));
      copyFileSync(
        join(assets, "protected-checks.mjs"),
        join(temp, "dist/protected-checks.mjs"),
      );
      write(join(temp, "original"), before.bytes);
      write(
        join(temp, "receipt.json"),
        encode({
          version: 1,
          original: hash(before.bytes),
          installed: hash(after),
          mode: before.mode,
        }),
      );
      write(
        join(temp, "consent.config.json"),
        encode({ servers, ...settings }),
      );
      const tokens = join(keys, "tools");
      if (credentials.size) {
        mkdirSync(tokens, { recursive: true, mode: 0o700 });
        privateDirectory(tokens);
      }
      for (const [file, value] of credentials) write(join(tokens, file), value);
      // A previous interrupted run may have saved this same original before replacing it.
      if (saved) renameSync(dir, `${dir}.previous-${randomUUID()}`);
      renameSync(temp, dir);
    } catch (error) {
      // It has a copy of the original file, which can hold a secret.
      rmSync(temp, { recursive: true, force: true });
      throw error;
    }
  }
}

export async function runInstaller(
  args: string[],
  io: Terminal,
): Promise<number> {
  const print = (line: string) => io.print(forTerminal(line, 8192));
  const command = Command.safeParse(args);
  if (!command.success) {
    print("Use consent-layer init or consent-layer uninstall.");
    return 2;
  }
  if (!io.interactive) {
    print("Run this command in an interactive terminal.");
    return 1;
  }
  const removing = command.data[0] === "uninstall";
  try {
    const plan = discover(io, removing);
    if (!plan.changes.length) {
      if (removing) print("No installed clients to restore.");
      else if (plan.alreadyInstalled) {
        print("The gateway is already installed.");
        print(`Open ${approvalsUrl(io.env)}`);
      } else
        print(
          "No MCP servers found. Check your Claude Desktop or Cursor settings.",
        );
      return 0;
    }
    const runtime = removing ? undefined : await preflight(io);
    print(
      "Close the listed clients before you continue. The diff hides the original arguments, URLs and environment values.",
    );
    for (const { name, before, dir, servers, alias, launch } of plan.changes) {
      print(`${name}  ${before.path}`);
      print(`Backup  ${join(dir, "original")}`);
      for (const server of servers)
        print(`${removing ? "+" : "-"} mcpServers.${server.name}`);
      print(
        removing
          ? `- mcpServers.${alias}`
          : `+ mcpServers.${alias} ${JSON.stringify(launch)}`,
      );
    }
    print(
      "Review the original server commands. Restarting a client can run them with your permissions.",
    );
    if (runtime)
      print("Each gateway starts with a copy of the active API rules.");
    else
      print(
        "The restored MCP servers will run directly. Private backups stay in the key directory.",
      );
    const word = removing ? "uninstall" : "install";
    if ((await io.ask(forTerminal(`Type ${word} to continue. `))) !== word) {
      print("Cancelled. No files changed.");
      return 1;
    }
    for (const { before, original } of plan.changes) {
      checkUnchanged(before);
      if (original !== before) checkUnchanged(original);
    }
    if (runtime) stage(plan, io.assets, runtime.settings);
    applyChanges(plan.changes);
    if (!runtime) {
      for (const { dir } of plan.changes)
        renameSync(dir, `${dir}.removed-${randomUUID()}`);
      print("Restored the original settings. Restart the listed clients.");
    } else {
      print("Restart the listed clients to start their gateways.");
      print(
        `After its first call, review each new gateway and its rules: ${consentCommand("gateways")}, ${consentCommand("revisions")}, or Rules on your paired phone.`,
      );
      print(`Open ${runtime.origin}`);
    }
    return 0;
  } catch (error) {
    if (error instanceof PromptAborted) {
      print("Stopped. No files changed.");
      return ABORTED_EXIT;
    }
    print(
      error instanceof InstallerError
        ? error.message
        : "Cannot finish. Check the permissions, package files and backups before you retry.",
    );
    return 1;
  }
}
