import { spawn, spawnSync } from "node:child_process";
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
import { Network } from "testcontainers";
import { freePort, raw } from "./helpers";
import {
  API_FILES,
  ENGINE,
  INSIDE,
  containerArgs,
  engine,
  imageName,
} from "./images";

const WEB = dirname(dirname(fileURLToPath(import.meta.url)));
const API_MAIN = join(WEB, "..", "api", "dist", "main.js");
const NEXT = join(WEB, "node_modules", ".bin", "next");

const IMAGES = process.env.E2E_IMAGES === "1";

async function until(
  what: string,
  ready: () => Promise<boolean>,
  log: () => string,
) {
  for (let i = 0; i < 300; i += 1) {
    if (await ready().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${what} did not start:\n${log().slice(-2000)}`);
}

/**
 * Throwaway Postgres and Redis, a key directory with every key and the credentials (chmod 600,
 * as consent:setup writes them), the real API and the production build of the app on loopback.
 * Tests reach them through E2E_WEB_PORT, E2E_API_URL and E2E_CONFIG_DIR. With E2E_IMAGES=1
 * (`pnpm test:images`) the API and the app are our images, on a network of their own.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  for (const built of [API_MAIN, join(WEB, ".next", "BUILD_ID")])
    if (!IMAGES && !existsSync(built))
      throw new Error(`${built} is missing: run pnpm build first`);
  const work = mkdtempSync(join(tmpdir(), "consent-e2e-"));
  const configHome = join(work, "config");
  const keys = join(configHome, "consent-layer");
  mkdirSync(keys, { recursive: true, mode: 0o700 });
  const redisPassword = randomBytes(24).toString("hex");
  const network = await new Network().start();
  const [postgres, redis] = await Promise.all([
    new PostgreSqlContainer("docker.io/library/postgres:16-alpine")
      .withNetwork(network)
      .withNetworkAliases("consent-layer-postgres")
      .start(),
    new RedisContainer("docker.io/library/redis:7-alpine")
      .withPassword(redisPassword)
      .withNetwork(network)
      .withNetworkAliases("consent-layer-redis")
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
    // A provider that does not answer. The API's tests have a real one.
    "sso.json": JSON.stringify({
      issuer: "https://127.0.0.1:1",
      client_id: "consent",
      client_secret: randomBytes(24).toString("hex"),
      name: "Example Login",
    }),
  };
  if (IMAGES) {
    files["migration-database.url"] = postgres.getConnectionUri();
    const app = new URL(postgres.getConnectionUri());
    app.username = "consent_app";
    app.password = randomBytes(24).toString("hex");
    files["database.url"] = app.href;
    files["audit-checkpoints.log"] = "";
  }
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
  if (IMAGES) {
    process.env.E2E_NETWORK = network.getName();
    const names = ["migrate", "api", "web"].map(
      (name) => `${network.getName()}-${name}`,
    );
    const [migrate, api, web] = names as [string, string, string];
    const start = (name: string, args: string[]) =>
      engine(
        "run",
        `--name=${name}`,
        `--network=${network.getName()}`,
        ...args,
      );
    const logs = (name: string) => {
      const run = spawnSync(ENGINE, ["logs", name], { encoding: "utf8" });
      return `${run.stdout}${run.stderr}`;
    };
    const stop = async () => {
      const said = names.map(logs).join("\n");
      engine("rm", "-f", ...names);
      await Promise.all([postgres.stop(), redis.stop()]);
      await network.stop();
      rmSync(work, { recursive: true, force: true });
      return said;
    };
    try {
      const url = ["migration-database.url", "database.url"];
      start(migrate, [
        ...containerArgs(keys, url),
        imageName("api"),
        "dist/consent-migrate.mjs",
      ]);
      start(api, [
        "--detach",
        "--network-alias=consent-layer-api",
        `--publish=127.0.0.1:${apiPort}:3001`,
        ...containerArgs(keys, [...API_FILES, "sso.json"], {
          REDIS_URL: "redis://consent-layer-redis:6379",
          CONSENT_WEB_ORIGINS: `http://localhost:${webPort}`,
        }),
        imageName("api"),
      ]);
      start(web, [
        "--detach",
        `--publish=127.0.0.1:${webPort}:3000`,
        ...containerArgs(keys, ["forwarder.key"], {
          CONSENT_WEB_ORIGINS: `http://localhost:${webPort}`,
        }),
        imageName("web"),
      ]);
      await until(
        "the API",
        async () => (await fetch(`${apiUrl}/health`)).ok,
        () => logs(api),
      );
      await until(
        "the app",
        async () => (await raw("/")).status === 200,
        () => logs(web),
      );
    } catch (err) {
      await stop();
      throw err;
    }
    process.env.E2E_API_URL = apiUrl;
    process.env.E2E_CONFIG_DIR = keys;
    return async () => {
      const said = await stop();
      // What the containers logged during the whole run.
      for (const [name, value] of Object.entries(files))
        if (value && said.includes(value.trim()))
          throw new Error(`A container logged ${name}`);
      const inside = said.split("\n").filter((line) => INSIDE.test(line));
      if (inside.length)
        throw new Error(
          `Logged, but only of use inside a container:\n${inside.slice(0, 20).join("\n")}`,
        );
    };
  }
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
    await network.stop();
    rmSync(work, { recursive: true, force: true });
  };
  try {
    await until(
      "the API",
      async () => (await fetch(`${apiUrl}/health`)).ok,
      () => readFileSync(apiLog, "utf8"),
    );
    await until(
      "the app",
      async () => (await raw("/")).status === 200,
      () => readFileSync(webLog, "utf8"),
    );
  } catch (err) {
    await teardown();
    throw err;
  }
  process.env.E2E_API_URL = apiUrl;
  process.env.E2E_CONFIG_DIR = keys;
  return teardown;
}
