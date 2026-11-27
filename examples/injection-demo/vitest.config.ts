import { configDefaults, defineConfig } from "vitest/config";

// The full demo (containers, API, gateway) is `pnpm test:integration`.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, "**/*.int.test.ts"] },
});
