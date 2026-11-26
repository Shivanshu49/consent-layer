import swc from "unplugin-swc";
import { configDefaults, defineConfig } from "vitest/config";

// SWC instead of esbuild: Nest DI needs emitDecoratorMetadata.
// Integration tests (*.int.test.ts) need containers: `pnpm test:integration`.
export default defineConfig({
  plugins: [swc.vite()],
  test: { exclude: [...configDefaults.exclude, "**/*.int.test.ts"] },
});
