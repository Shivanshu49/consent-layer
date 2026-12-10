import { configDefaults, defineConfig } from "vitest/config";

// Playwright's specs (e2e/) need the whole stack: `pnpm test:e2e`.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, "e2e/**", ".next/**"] },
});
