import { defineConfig, devices } from "@playwright/test";
import { freePort } from "./e2e/helpers";

// Picked once in the main process; workers load this file again and inherit the variable.
process.env.E2E_WEB_PORT ??= String(await freePort());

// The whole stack (Postgres, Redis, the API, `next start`) runs once, in global-setup.ts: one
// owner, one database, so one worker.
export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? "github" : "list",
  use: {
    // A passkey's RP ID is a hostname, never an IP: the app is opened as localhost.
    baseURL: `http://localhost:${process.env.E2E_WEB_PORT}`,
    trace: "retain-on-failure",
  },
  // The virtual authenticator is a Chrome DevTools Protocol feature.
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
