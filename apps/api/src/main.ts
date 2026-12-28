import { Logger } from "@nestjs/common";
import { forTerminal } from "@consent-layer/core";
import { DrizzleQueryError } from "drizzle-orm";
import { createApi } from "./app.module.js";
import { loadEnv } from "./env.js";
import { JsonLog } from "./log.js";

/** Why the API cannot start. In our image on one line, without the stack: it names files in there. */
const stop = (err: unknown): never => {
  if (process.env.CONSENT_CONTAINER === undefined) throw err;
  const reason = (
    err instanceof DrizzleQueryError ? err.cause : err
  ) as NodeJS.ErrnoException;
  // Node gives a refused connection a code and no message.
  const text = reason.message || (reason.code ?? "unknown error");
  const line = text.split("\n").map((part) => part.trim());
  console.error(`The API did not start: ${forTerminal(line.join(" "), 600)}`);
  process.exit(1);
};

const { env, api } = await start().catch(stop);
async function start() {
  Logger.overrideLogger(new JsonLog());
  const env = loadEnv();
  for (const warning of env.warnings ?? []) new Logger("Env").warn(warning);
  return { env, api: await createApi(env) };
}
let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  // Something that hangs must not keep it alive: the lease and the sweep handle what is left.
  setTimeout(() => {
    new Logger("Main").error("The API did not close in 20 seconds. It stops now."); // prettier-ignore
    process.exit(1);
  }, 20_000).unref();
  void api.close().finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
await api.app.listen(env.port, env.host).catch(stop);
