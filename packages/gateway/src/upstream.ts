import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  type ServerConfig,
  serverEnv,
  serverHeaders,
  serverSecrets,
} from "./config.js";
import type { Upstream } from "./gateway.js";

/** How to start, or to reach, one tool server of the config. */
export function upstream(
  server: ServerConfig,
  cwd: string,
  from: NodeJS.ProcessEnv = process.env,
): Upstream {
  // Credential files are read now: a missing or readable-by-others one stops the start.
  const env = serverEnv(server, from);
  const headers = serverHeaders(server, from);
  const transport = () =>
    "url" in server
      ? new StreamableHTTPClientTransport(
          new URL(server.url),
          // A redirect would take the token to another place.
          headers ? { requestInit: { headers, redirect: "error" } } : {},
        )
      : new StdioClientTransport({
          command: server.command,
          args: server.args,
          ...(env ? { env } : {}),
          cwd,
        });
  return {
    name: server.name,
    transport,
    secrets: serverSecrets(server, from),
    ...(server.timeout_sec ? { timeoutMs: server.timeout_sec * 1000 } : {}),
  };
}
