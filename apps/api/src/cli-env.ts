import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { dotenv } from "./doctor.js";

const Port = z.coerce.number().int().min(1).max(65_535);
const ApiUrl = z
  .url({ protocol: /^https?$/ })
  .refine((url) => !/[@?#]/.test(url));

/**
 * What the consent:* commands that call the API read: CONSENT_WEB_ORIGINS from the environment,
 * else `.env` in `cwd` (as consent:setup reads it; an empty value counts as unset; none in the npm
 * package), else the default (it only narrows which links they accept). The API's address comes from the environment
 * only, as the API reads it: CONSENT_API_URL, else `http://127.0.0.1:<API_PORT>`, else port 3001.
 * Never from `.env`: a file in the project must not choose where approver tokens are sent.
 */
export function cliEnv(
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
): {
  webOrigins: string | undefined;
  originsFrom: "environment" | ".env" | "default";
  apiUrl: string;
} {
  let file = new Map<string, string>();
  try {
    if (cwd !== undefined)
      file = dotenv(readFileSync(join(cwd, ".env"), "utf8"));
  } catch {
    // no .env: the environment and the defaults
  }
  const pick = (name: string) =>
    env[name]
      ? { value: env[name], from: "environment" as const }
      : file.get(name)
        ? { value: file.get(name), from: ".env" as const }
        : { value: undefined, from: "default" as const };
  const origins = pick("CONSENT_WEB_ORIGINS");
  const parsed = Port.safeParse(env.API_PORT || 3001);
  if (!parsed.success)
    throw new Error(
      "API_PORT in the environment must be a port number (1-65535)",
    );
  const url = env.CONSENT_API_URL;
  // Commands print the address, so it has no password in it. And the refusal does not say it.
  if (url && !ApiUrl.safeParse(url).success)
    throw new Error(
      "CONSENT_API_URL in the environment must be an address such as http://127.0.0.1:3001, without a name or a password",
    );
  return {
    webOrigins: origins.value,
    originsFrom: origins.from,
    apiUrl: url || `http://127.0.0.1:${parsed.data}`,
  };
}
