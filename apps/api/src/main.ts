import { Logger } from "@nestjs/common";
import { forTerminal } from "@consent-layer/core";
import { DrizzleQueryError } from "drizzle-orm";
import { createApi } from "./app.module.js";
import { loadEnv } from "./env.js";

/** Why the API cannot start, on one line: no stack, which names files you cannot open in a container. */
const stop = (err: unknown): never => {
  const reason = (
    err instanceof DrizzleQueryError ? err.cause : err
  ) as NodeJS.ErrnoException;
  // Node gives a refused connection a code and no message.
  console.error(
    `The API did not start: ${forTerminal(reason.message || (reason.code ?? "unknown error"), 600)}`,
  );
  process.exit(1);
};

const { env, api } = await start().catch(stop);
async function start() {
  const env = loadEnv();
  for (const warning of env.warnings ?? []) new Logger("Env").warn(warning);
  return { env, api: await createApi(env) };
}
let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  void api.close().finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
await api.app.listen(env.port, env.host).catch(stop);
