import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  globalIgnores([
    "**/dist/",
    "**/.next/",
    "**/.turbo/",
    "**/next-env.d.ts",
    "**/.venv*/",
    // The native projects are made by Expo. Its configuration has no type.
    "apps/mobile/android/",
    "apps/mobile/ios/",
    "apps/mobile/metro.config.mjs",
  ]),
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  { files: ["**/*.js"], extends: [tseslint.configs.disableTypeChecked] },
  {
    // The phone's service worker: a classic script with a worker's globals.
    files: ["apps/web/public/sw.js"],
    languageOptions: {
      sourceType: "script",
      globals: Object.fromEntries(
        [
          "self",
          "indexedDB",
          "crypto",
          "CryptoKey",
          "TextEncoder",
          "fetch",
          "AbortSignal",
          "btoa",
          "URL",
          "console",
        ].map((name) => [name, "readonly"]),
      ),
    },
  },
  prettier,
);
