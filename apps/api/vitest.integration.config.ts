import swc from "unplugin-swc";
import { defineConfig } from "vitest/config";

// Starts Postgres and Redis once (Testcontainers); see CONTRIBUTING.md for podman.
export default defineConfig({
  plugins: [swc.vite()],
  test: {
    include: ["src/**/*.int.test.ts"],
    globalSetup: ["./test/containers.ts"],
    // One database for every file: run them one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 180_000,
  },
});
