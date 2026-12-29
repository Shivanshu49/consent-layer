import { type ChildProcess, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  approverPublicKey,
  readKeyFile,
  requestBinding,
  signServiceToken,
} from "@consent-layer/core";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer } from "@testcontainers/redis";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const REPO = here("../../../");
// The built server, whether this runs from dist/ (pnpm demo) or src/ (the test).
export const FAKE_GMAIL = here("../dist/fake-gmail.js");
export const API_MAIN = join(REPO, "apps/api/dist/main.js");
export const GATEWAY_MAIN = join(REPO, "packages/gateway/dist/main.js");
/** The gateway: ours, or the Rust daemon that DAEMON_BIN names (docs/daemon.md). */
export const gateway = (config: string): [string, string[]] => {
  const daemon = process.env.DAEMON_BIN;
  const args = ["--config", config];
  return daemon ? [daemon, args] : [process.execPath, [GATEWAY_MAIN, ...args]];
};
export const MANIFESTS = here("../manifests");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });
}

export async function connect(
  command: string,
  args: string[],
  env: Record<string, string>,
) {
  const client = new Client({ name: "naive-agent", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command, args, env, stderr: "ignore" }),
  );
  return client;
}

export interface Stack {
  work: string;
  keys: string;
  baseEnv: Record<string, string>;
  apiUrl: string;
  /** Runs SQL as the database's owner. */
  sql: (text: string) => Promise<void>;
  stop: () => Promise<void>;
}

/** Postgres, Redis and the API with throwaway keys and state, all under one temp directory. */
export async function startStack(
  apiEnv: Record<string, string> = {},
): Promise<Stack> {
  const work = mkdtempSync(join(tmpdir(), "consent-demo-"));
  const keys = join(work, "config", "consent-layer");
  mkdirSync(keys, { recursive: true, mode: 0o700 });
  for (const name of ["service", "approver", "audit", "session", "forwarder"])
    writeFileSync(
      join(keys, `${name}.key`),
      randomBytes(32).toString("base64"),
      {
        mode: 0o600,
      },
    );
  // All the API gets of the approver's key.
  writeFileSync(
    join(keys, "approver.pub"),
    approverPublicKey(
      readKeyFile("approver", join(keys, "approver.key")),
    ).toString("base64"),
    { mode: 0o600 },
  );
  const baseEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? work,
    XDG_CONFIG_HOME: join(work, "config"),
    DO_NOT_TRACK: "1",
  };
  let api: ChildProcess | undefined;
  const containers: { stop: () => Promise<unknown> }[] = [];
  const stop = async () => {
    api?.kill();
    await Promise.allSettled(containers.map((c) => c.stop()));
    rmSync(work, { recursive: true, force: true });
  };
  try {
    const redisPassword = randomBytes(24).toString("hex");
    const [postgres, redis] = await Promise.all([
      new PostgreSqlContainer("docker.io/library/postgres:16-alpine").start(),
      new RedisContainer("docker.io/library/redis:7-alpine")
        .withPassword(redisPassword)
        .start(),
    ]);
    containers.push(postgres, redis);
    // Like the keys: chmod 600 files in the throwaway config dir, never the environment.
    for (const [name, value] of [
      ["database.url", postgres.getConnectionUri()],
      ["redis.password", redisPassword],
      ["data.key", randomBytes(32).toString("base64")],
      // The push key is a P-256 private key, as consent:setup writes it.
      [
        "vapid.key",
        Buffer.from(
          generateKeyPairSync("ec", {
            namedCurve: "prime256v1",
          }).privateKey.export({ format: "jwk" }).d!,
          "base64url",
        ).toString("base64"),
      ],
    ] as const)
      writeFileSync(join(keys, name), value, { mode: 0o600 });
    const port = await freePort();
    // One DB role is fine for a demo; the API's "running as owner" warning goes nowhere (stdio ignored).
    api = spawn(process.execPath, [API_MAIN], {
      env: {
        ...baseEnv,
        ...apiEnv,
        REDIS_URL: `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`,
        API_PORT: String(port),
      },
      stdio: "ignore",
    });
    const apiUrl = `http://127.0.0.1:${port}`;
    for (let i = 0; ; i += 1) {
      if (
        await fetch(`${apiUrl}/health`).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
      if (i > 300) throw new Error("the API did not start");
      await sleep(100);
    }
    const sql = async (text: string) => {
      const { exitCode, output } = await postgres.exec([
        "psql",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        postgres.getUsername(),
        "-d",
        postgres.getDatabase(),
        "-c",
        text,
      ]);
      if (exitCode !== 0) throw new Error(output);
    };
    return { work, keys, baseEnv, apiUrl, sql, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

/** What you do in the terminal, with the approver's key. */
export async function asApprover(
  { keys, apiUrl }: Stack,
  method: "GET" | "POST",
  path: string,
  body?: object,
) {
  const token = signServiceToken(
    readKeyFile("approver", join(keys, "approver.key")),
    "approver",
    Date.now(),
    requestBinding(method, path, body),
  );
  const reply = await fetch(apiUrl + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!reply.ok) throw new Error(`${path}: ${await reply.text()}`);
  return (await reply.json()) as Record<string, unknown>;
}
