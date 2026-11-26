import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer } from "@testcontainers/redis";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    databaseUrl: string;
    redisUrl: string;
  }
}

// Fully qualified: podman refuses short names without a TTY.
const POSTGRES = "docker.io/library/postgres:16-alpine";
const REDIS = "docker.io/library/redis:7-alpine";

export default async function setup(project: TestProject) {
  const [postgres, redis] = await Promise.all([
    new PostgreSqlContainer(POSTGRES).start(),
    new RedisContainer(REDIS).start(),
  ]);
  project.provide("databaseUrl", postgres.getConnectionUri());
  project.provide("redisUrl", redis.getConnectionUrl());
  return async () => {
    await Promise.all([postgres.stop(), redis.stop()]);
  };
}
