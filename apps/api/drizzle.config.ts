import { defineConfig } from "drizzle-kit";

// `pnpm --filter @consent-layer/api db:generate` writes a migration for schema changes.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db.ts",
  out: "./drizzle",
  casing: "snake_case",
});
