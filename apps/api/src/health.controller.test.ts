import { randomBytes } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterEach, expect, it } from "vitest";
import type { ActionsService } from "./actions.service.js";
import { AppModule } from "./app.module.js";

// No containers: the service is a stub. Postgres-backed behaviour is in *.int.test.ts.
let app: INestApplication | undefined;
afterEach(() => app?.close());

async function start(ping: () => Promise<void>) {
  const service = { ping, getKillSwitch: () => Promise.resolve(false) };
  const moduleRef = await Test.createTestingModule({
    imports: [
      AppModule.register(service as unknown as ActionsService, {
        gateway: randomBytes(32),
        approver: randomBytes(32),
      }),
    ],
  }).compile();
  app = moduleRef.createNestApplication();
  await app.listen(0, "127.0.0.1");
  return app.getUrl();
}

it("GET /health is public and ok while Postgres answers", async () => {
  const url = await start(() => Promise.resolve());
  const res = await fetch(`${url}/health`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ status: "ok" });
});

it("GET /health is 503 when Postgres does not answer", async () => {
  const url = await start(() =>
    Promise.reject(new Error("connection refused")),
  );
  const res = await fetch(`${url}/health`);
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ status: "unavailable" });
});

it("every other route needs a service token", async () => {
  const url = await start(() => Promise.resolve());
  expect((await fetch(`${url}/kill-switch`)).status).toBe(401);
});
