import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { approverPublicKey } from "@consent-layer/core";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer } from "@testcontainers/redis";
import { freePort, raw } from "./helpers";

const WEB = dirname(dirname(fileURLToPath(import.meta.url)));
const API_MAIN = join(WEB, "..", "api", "dist", "main.js");
const NEXT = join(WEB, "node_modules", ".bin", "next");

async function until(what: string, ready: () => Promise<boolean>, log: string) {
  for (let i = 0; i < 300; i += 1) {
    if (await ready().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `${what} did not start:\n${readFileSync(log, "utf8").slice(-2000)}`,
  );
}

/**
 * Throwaway Postgres and Redis, a key directory with every key and the credentials (chmod 600,
 * as consent:setup writes them), the real API and the production build of the app on loopback.
 * Tests reach them through E2E_WEB_PORT, E2E_API_URL and E2E_CONFIG_DIR.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  for (const built of [API_MAIN, join(WEB, ".next", "BUILD_ID")])
    if (!existsSync(built))
      throw new Error(`${built} is missing: run pnpm build first`);
  const work = mkdtempSync(join(tmpdir(), "consent-e2e-"));
  const configHome = join(work, "config");
  const keys = join(configHome, "consent-layer");
  mkdirSync(keys, { recursive: true, mode: 0o700 });
  const redisPassword = randomBytes(24).toString("hex");
  const [postgres, redis] = await Promise.all([
    new PostgreSqlContainer("docker.io/library/postgres:16-alpine").start(),
    new RedisContainer("docker.io/library/redis:7-alpine")
      .withPassword(redisPassword)
      .start(),
  ]);
  const key = () => `${randomBytes(32).toString("base64")}\n`;
  const approver = randomBytes(32);
  const files: Record<string, string> = {
    "service.key": key(),
    "approver.key": `${approver.toString("base64")}\n`,
    "approver.pub": `${approverPublicKey(approver).toString("base64")}\n`,
    "audit.key": key(),
    "session.key": key(),
    "forwarder.key": key(),
    // A P-256 private key, as consent:setup writes it.
    "vapid.key": `${Buffer.from(
      generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export(
        { format: "jwk" },
      ).d!,
      "base64url",
    ).toString("base64")}\n`,
    "data.key": key(),
    "database.url": postgres.getConnectionUri(),
    "redis.password": redisPassword,
  };
  for (const [name, value] of Object.entries(files))
    writeFileSync(join(keys, name), value, { mode: 0o600 });

  const webPort = Number(process.env.E2E_WEB_PORT);
  const apiPort = await freePort();
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? work,
    XDG_CONFIG_HOME: configHome,
    CONSENT_WEB_ORIGINS: `http://localhost:${webPort}`,
    DO_NOT_TRACK: "1",
  };
  const apiLog = join(work, "api.log");
  const webLog = join(work, "web.log");
  const api = spawn(process.execPath, [API_MAIN], {
    env: {
      ...env,
      REDIS_URL: `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`,
      API_PORT: String(apiPort),
    },
    stdio: ["ignore", openSync(apiLog, "w"), openSync(apiLog, "a")],
  });
  const web = spawn(NEXT, ["start", "-H", "127.0.0.1", "-p", String(webPort)], {
    cwd: WEB,
    env: { ...env, CONSENT_API_URL: apiUrl, NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", openSync(webLog, "w"), openSync(webLog, "a")],
  });
  const teardown = async () => {
    api.kill();
    web.kill();
    await Promise.all([postgres.stop(), redis.stop()]);
    rmSync(work, { recursive: true, force: true });
  };
  try {
    await until(
      "the API",
      async () => (await fetch(`${apiUrl}/health`)).ok,
      apiLog,
    );
    await until("the app", async () => (await raw("/")).status === 200, webLog);
  } catch (err) {
    await teardown();
    throw err;
  }
  process.env.E2E_API_URL = apiUrl;
  process.env.E2E_CONFIG_DIR = keys;
  return teardown;
}
