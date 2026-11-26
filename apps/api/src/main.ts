import { Logger } from "@nestjs/common";
import { createApi } from "./app.module.js";
import { loadEnv } from "./env.js";

const env = loadEnv();
for (const warning of env.warnings ?? []) new Logger("Env").warn(warning);
const api = await createApi(env);
let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  void api.close().finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
await api.app.listen(env.port, env.host);
