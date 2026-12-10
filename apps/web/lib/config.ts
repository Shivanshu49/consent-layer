import { existsSync } from "node:fs";
import { forwarderSecretFile, readKeyFile } from "@consent-layer/core/secrets";
import { parseWebOrigins } from "@consent-layer/core/web-origins";
import { z } from "zod";

export interface Config {
  /** `CONSENT_WEB_ORIGINS`, as the API parses it: the only hosts the app answers. */
  webOrigins: string[];
  /** Where the API listens: plain http on 127.0.0.1 only, since cookies travel with each request. */
  apiUrl: URL;
  /** Signs the forwarder token on each request to the API (never sent to the browser). */
  forwarderKey: Buffer;
}

const ApiUrl = z
  .url({
    protocol: /^http$/,
    // Never a name such as localhost: what it resolves to is outside the app's control.
    hostname: /^127\.0\.0\.1$/,
    error:
      "CONSENT_API_URL must be http://127.0.0.1:<port> (the API on this machine)",
  })
  .transform((value) => new URL(value))
  .refine(
    (url) =>
      url.pathname === "/" && !url.search && !url.username && !url.password,
    "CONSENT_API_URL must be just http://127.0.0.1:<port>, without a path or credentials",
  );

/** The app's settings from the environment; throws (never the key) on anything it cannot use. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const { webOrigins } = parseWebOrigins(env.CONSENT_WEB_ORIGINS);
  const apiUrl = ApiUrl.safeParse(
    env.CONSENT_API_URL ?? "http://127.0.0.1:3001",
  );
  if (!apiUrl.success)
    throw new Error(
      apiUrl.error.issues[0]?.message ?? "CONSENT_API_URL is invalid",
    );
  if (env.CONSENT_FORWARDER_SECRET !== undefined)
    throw new Error(
      "CONSENT_FORWARDER_SECRET must not be set in the environment; put it in a chmod 600 file outside the workspace (CONSENT_FORWARDER_SECRET_FILE)",
    );
  const file = forwarderSecretFile(env);
  if (!existsSync(file))
    throw new Error("forwarder.key is missing. Run pnpm consent:setup.");
  return {
    webOrigins,
    apiUrl: apiUrl.data,
    forwarderKey: readKeyFile("CONSENT_FORWARDER_SECRET_FILE", file),
  };
}
