import { defineConfig } from "vitest/config";

/**
 * Our own tests of what the Rust daemon has too, and the daemon answers each question beside them
 * (test/second-opinion.ts). CONFORMANCE_BIN is the built daemon.
 */
export default defineConfig({
  test: {
    include: [
      ...["canonical-json", "decide", "gateway-config", "manifest"],
      ...["policy-set", "protected-commands", "protected-commands.installed"],
      ...["protected-paths", "secrets", "settle-manifest", "tool-review"],
      ...["trust", "summary"],
    ]
      .map((name) => `src/${name}.test.ts`)
      .concat("test/fuzz.conformance.ts"),
    setupFiles: ["test/second-opinion.core.ts"],
    // The rules about paths and commands have a time limit.
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
