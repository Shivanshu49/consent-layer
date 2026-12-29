import { defineConfig } from "vitest/config";

/** Our tests of the gateway, with the Rust daemon in its place (test/daemon.gateway.ts). */
export default defineConfig({
  test: {
    include: [
      "src/gateway.test.ts",
      "src/reliability.test.ts",
      "src/tool-safety.test.ts",
      "test/daemon.own.ts",
    ],
    setupFiles: ["test/daemon.gateway.ts"],
    testTimeout: 30_000,
  },
});
