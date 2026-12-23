import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { KEY_FILES, writeSecret } from "@consent-layer/api/cli";
import {
  CREDENTIAL_FILES,
  forTerminal,
  keyDirectory,
  parseWebOrigins,
  readSecretFile,
} from "@consent-layer/core";
import { z } from "zod";
import { StackError } from "./engine.js";
import { json } from "./install.js";

/** Every variable that moves one of our files. `up` saves the ones you set. */
const FILE_VARIABLES = [
  "CONSENT_APPROVER_SECRET_FILE",
  "CONSENT_APPROVER_PUBLIC_KEY_FILE",
  "CONSENT_SERVICE_SECRET_FILE",
  "CONSENT_AUDIT_KEY_FILE",
  "CONSENT_AUDIT_ANCHOR_FILE",
  "CONSENT_SESSION_SECRET_FILE",
  "CONSENT_FORWARDER_SECRET_FILE",
  "CONSENT_VAPID_KEY_FILE",
  ...Object.values(CREDENTIAL_FILES).map(([variable]) => variable),
] as const;

export const Port = z.coerce.number().int().min(1).max(65_535);

/**
 * What `up` remembers, in the key directory. Never an image, the stack's name or the network: those
 * are fixed when the package is built. An unknown field is refused, not ignored.
 */
export const Settings = z.strictObject({
  version: z.literal(1),
  engine: z.enum(["docker", "podman"]),
  api_port: z.int().min(1).max(65_535),
  web_origins: z
    .array(z.string())
    .min(1)
    .max(10)
    .refine((origins) => {
      try {
        return (
          parseWebOrigins(origins.join(",")).webOrigins.join() ===
          origins.join()
        );
      } catch {
        return false;
      }
    }, "origins that share one hostname, such as http://localhost:3000"),
  files: z.partialRecord(
    z.enum(FILE_VARIABLES),
    z.string().refine(isAbsolute, "a full path"),
  ),
  /**
   * The label of a database volume in which Postgres has not been ready even once. Its first start
   * can be cut off, which leaves a server without a database. `up` then starts that volume over.
   */
  creating_database: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
});
export type Settings = z.infer<typeof Settings>;

export const settingsFile = (env: NodeJS.ProcessEnv, home: string) =>
  join(keyDirectory(env, home), "settings.json");

/** Read like a key file: a regular file, yours, chmod 600. Undefined if there is none. */
export function readSettings(
  env: NodeJS.ProcessEnv,
  home: string,
): Settings | undefined {
  const path = settingsFile(env, home);
  if (!existsSync(path)) return undefined;
  let value: unknown;
  try {
    value = json(Buffer.from(readSecretFile("settings.json", path)));
  } catch (error) {
    throw new StackError(
      error instanceof SyntaxError
        ? `settings.json (${path}) is not valid JSON.`
        : (error as Error).message,
    );
  }
  const settings = Settings.safeParse(value);
  if (settings.success) return settings.data;
  const { path: at, message } = settings.error.issues[0]!;
  throw new StackError(
    forTerminal(
      `settings.json (${path}) has a value that up did not write (${[...at.map(String), message].join(": ")}). Find out who changed it. If it was you, correct it, or remove the file and set your ports and origins again for the next up.`,
      600,
    ),
  );
}

export const writeSettings = (
  env: NodeJS.ProcessEnv,
  home: string,
  settings: Settings,
) =>
  writeSecret(
    settingsFile(env, home),
    JSON.stringify(Settings.parse(settings), null, 2),
    true,
  );

/** The commands use what `up` saved, unless you set the variable yourself for this one. */
export function applySettings(env: NodeJS.ProcessEnv, home: string) {
  const settings = readSettings(env, home);
  if (!settings) return;
  const saved = {
    // CONSENT_API_URL is the more exact of the two: never set the other one against it.
    ...(env.CONSENT_API_URL ? {} : { API_PORT: String(settings.api_port) }),
    CONSENT_WEB_ORIGINS: settings.web_origins.join(","),
    ...settings.files,
  };
  for (const [name, value] of Object.entries(saved)) env[name] ??= value;
}

/** Your key files by their names, where they are now. */
export const keyFiles = (env: NodeJS.ProcessEnv, home: string) =>
  Object.fromEntries(
    KEY_FILES.map(({ name, path }) => [name, path(env, home)]),
  );
