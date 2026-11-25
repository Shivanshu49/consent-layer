import swc from "unplugin-swc";
import { defineConfig } from "vitest/config";

// SWC instead of esbuild: Nest DI needs emitDecoratorMetadata.
export default defineConfig({ plugins: [swc.vite()] });
