import { defineConfig } from "vitest/config";

/** As in packages/core: the Rust daemon answers what these tests ask our provenance tracker. */
export default defineConfig({
  test: {
    include: [
      "src/provenance.test.ts",
      "src/red-team.test.ts",
      "test/config.conformance.ts",
      "test/provenance.conformance.ts",
    ],
    setupFiles: ["test/second-opinion.gateway.ts"],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
