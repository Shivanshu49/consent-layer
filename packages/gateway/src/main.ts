#!/usr/bin/env node
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { isMainThread } from "node:worker_threads";
import { z } from "zod";
import { loadServiceSecret } from "@consent-layer/core";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
  type ServerConfig,
  assertNoApproverSecret,
  loadAllManifests,
  loadConfig,
  protectedPathsFor,
  serverEnv,
  watchKillSwitch,
} from "./config.js";
import { httpConsentApi } from "./api-client.js";
import { type Upstream, startGateway, stderrLog } from "./gateway.js";
import { openOfflineBuffer } from "./offline-buffer.js";
import { loadGatewayId, openProposalStore } from "./proposal-store.js";
import { openToolPins } from "./tool-pins.js";

function upstream(server: ServerConfig, cwd: string): Upstream {
  // Credential files are read now: a missing or readable-by-others one stops the start.
  const env = serverEnv(server);
  const transport = () =>
    "url" in server
      ? new StreamableHTTPClientTransport(new URL(server.url))
      : new StdioClientTransport({
          command: server.command,
          args: server.args,
          ...(env ? { env } : {}),
          cwd,
        });
  return {
    name: server.name,
    transport,
    ...(server.timeout_sec ? { timeoutMs: server.timeout_sec * 1000 } : {}),
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      cwd: { type: "string" },
      config: {
        type: "string",
        default: process.env.CONSENT_CONFIG ?? "consent.config.json",
      },
    },
  });
  assertNoApproverSecret(process.env);
  // Refuse to start without the secret: without the API nothing but reads could ever run.
  const { secret, warning } = loadServiceSecret(process.env);
  if (warning)
    stderrLog({ event: "dev_secret_in_env", level: "warn", message: warning });
  const config = await loadConfig(values.config);
  // Installed configs live with the private keys. Never start an upstream in that directory.
  const cwd = z
    .string()
    .refine(isAbsolute, "Use an absolute working directory.")
    .parse(values.cwd ?? config.dir);
  if (config.secret_warning)
    stderrLog({
      event: "config_holds_secrets",
      level: "error",
      message: config.secret_warning,
    });
  const { manifests, bundled } = await loadAllManifests(config.manifests_dir);
  const buffer = await openOfflineBuffer(
    join(config.state_dir, "offline-events.jsonl"),
    stderrLog,
  );
  const gateway = await startGateway({
    toolPins: await openToolPins(join(config.state_dir, "tools"), stderrLog),
    api: httpConsentApi({ url: config.api_url, secret }),
    buffer,
    // Persistent, so actions held before a restart still come back to this gateway and run.
    gatewayId: await loadGatewayId(config.state_dir),
    proposals: await openProposalStore(
      join(config.state_dir, "proposals.json"),
      stderrLog,
    ),
    protectedPaths: protectedPathsFor(
      config,
      values.config,
      process.env,
      undefined,
      cwd,
    ),
    upstreams: config.servers.map((server) => upstream(server, cwd)),
    manifests,
    bundled,
    aliases: config.aliases,
    kill_switch: config.kill_switch,
    policies: config.policies,
    limits: config.limits,
    provenance: config.provenance,
    my_domains: config.my_domains,
  });

  const stopWatching = watchKillSwitch(
    values.config,
    config,
    gateway.setKillSwitch,
    stderrLog,
    undefined,
    gateway.setPolicies,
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
    api_url: config.api_url,
    kill_switch: config.kill_switch,
  });
}

// Guard fallback when a bundle runs as a check worker without a separate worker file.
if (isMainThread)
  main().catch((err: unknown) => {
    stderrLog({
      event: "gateway_failed",
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  });
