import { existsSync } from "node:fs";
import { inContainer } from "@consent-layer/core/container";
import { forwarderSecretFile, readKeyFile } from "@consent-layer/core/secrets";
import { parseWebOrigins } from "@consent-layer/core/web-origins";
import { z } from "zod";
import { command } from "./command";

export interface Config {
  /** `CONSENT_WEB_ORIGINS`, as the API parses it: the only hosts the app answers. */
  webOrigins: string[];
  /**
   * Where the API listens: plain http on 127.0.0.1 only, since cookies travel with each request.
   * In our image, the API's container on their own network.
   */
  apiUrl: URL;
  /** Signs the forwarder token on each request to the API (never sent to the browser). */
  forwarderKey: Buffer;
}

/** The API's container on the containers' own network. */
const CONTAINER_API = "http://consent-layer-api:3001";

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
  const container = inContainer(env);
  const url =
    env.CONSENT_API_URL ??
    (container ? CONTAINER_API : "http://127.0.0.1:3001");
  // In our image also that one address, exactly as written.
  const apiUrl =
    container && url === CONTAINER_API
      ? { success: true as const, data: new URL(url) }
      : ApiUrl.safeParse(url);
  if (!apiUrl.success)
    throw new Error(
      container
        ? `CONSENT_API_URL must be ${CONTAINER_API}: unset it`
        : (apiUrl.error.issues[0]?.message ?? "CONSENT_API_URL is invalid"),
    );
  if (env.CONSENT_FORWARDER_SECRET !== undefined)
    throw new Error(
      "CONSENT_FORWARDER_SECRET must not be set in the environment; put it in a chmod 600 file outside the workspace (CONSENT_FORWARDER_SECRET_FILE)",
    );
  const file = forwarderSecretFile(env);
  if (!existsSync(file))
    throw new Error(`forwarder.key is missing. Run ${command("setup")}.`);
  return {
    webOrigins,
    apiUrl: apiUrl.data,
    forwarderKey: readKeyFile("CONSENT_FORWARDER_SECRET_FILE", file),
  };
}
