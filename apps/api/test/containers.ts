import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer } from "@testcontainers/redis";
import pg from "pg";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    /** The owner (migration role): runs DDL; tests also use it to inspect and tamper. */
    ownerUrl: string;
    /** The runtime role's credentials (no database): the API connects with these. */
    runtimeUser: string;
    runtimePassword: string;
    redisUrl: string;
  }
}

// Fully qualified: podman refuses short names without a TTY.
const POSTGRES = "docker.io/library/postgres:16-alpine";
const REDIS = "docker.io/library/redis:7-alpine";
export const RUNTIME_USER = "consent_app";
const RUNTIME_PASSWORD = "consent_app_test";

export default async function setup(project: TestProject) {
  const [postgres, redis] = await Promise.all([
    new PostgreSqlContainer(POSTGRES).start(),
    new RedisContainer(REDIS).start(),
  ]);
  // Two roles, as in production: the owner migrates; the API runs as a role that owns nothing.
  const owner = new pg.Client({
    connectionString: postgres.getConnectionUri(),
  });
  await owner.connect();
  await owner.query(
    `create role ${RUNTIME_USER} login password '${RUNTIME_PASSWORD}'`,
  );
  await owner.end();
  project.provide("ownerUrl", postgres.getConnectionUri());
  project.provide("runtimeUser", RUNTIME_USER);
  project.provide("runtimePassword", RUNTIME_PASSWORD);
  project.provide("redisUrl", redis.getConnectionUrl());
  return async () => {
    await Promise.all([postgres.stop(), redis.stop()]);
  };
}
