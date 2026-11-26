#!/usr/bin/env node
import { parseArgs } from "node:util";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
  type ServerConfig,
  loadAllManifests,
  loadConfig,
  watchKillSwitch,
} from "./config.js";
import { type Upstream, startGateway, stderrLog } from "./gateway.js";

function upstream(server: ServerConfig, cwd: string): Upstream {
  const transport =
    "url" in server
      ? new StreamableHTTPClientTransport(new URL(server.url))
      : new StdioClientTransport({
          command: server.command,
          args: server.args,
          ...(server.env ? { env: server.env } : {}),
          cwd,
        });
  return { name: server.name, transport };
}

async function main() {
  const { values } = parseArgs({
    options: {
      config: {
        type: "string",
        default: process.env.CONSENT_CONFIG ?? "consent.config.json",
      },
    },
  });
  const config = await loadConfig(values.config);
  const manifests = await loadAllManifests(config.manifests_dir);
  const gateway = await startGateway({
    upstreams: config.servers.map((server) => upstream(server, config.dir)),
    manifests,
    aliases: config.aliases,
    kill_switch: config.kill_switch,
    policies: config.policies,
    limits: config.limits,
    provenance: config.provenance,
  });

  const stopWatching = watchKillSwitch(
    values.config,
    config,
    gateway.setKillSwitch,
    stderrLog,
  );

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    stopWatching();
    void gateway.close().finally(() => process.exit(0));
  };
  gateway.server.onclose = shutdown;
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await gateway.server.connect(new StdioServerTransport());
  stderrLog({
    event: "gateway_ready",
    servers: config.servers.map((s) => s.name),
    kill_switch: config.kill_switch,
  });
}

main().catch((err: unknown) => {
  stderrLog({
    event: "gateway_failed",
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
