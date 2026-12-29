import { hostCommand } from "@consent-layer/core/container";

/** What comes before a command's name: `pnpm consent:` in a checkout, the installed command in our image. */
export const commandPrefix = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CONSENT_CONTAINER === "1" ? `${hostCommand(env)} ` : "pnpm consent:";

/**
 * The browser cannot read the app's environment, so the page carries the prefix
 * (`<html data-command-prefix>`, layout.tsx). The mobile app has no page, and sets it here.
 */
export const page: { prefix: () => string } = {
  prefix: () => document.documentElement.dataset.commandPrefix ?? "",
};

/**
 * How you run a Consent Layer command, for every text that names one. Next.js takes the first case
 * out of the scripts for browsers, but only if it is written as `typeof window`.
 */
export const command = (name: string): string =>
  (typeof window === "undefined" ? commandPrefix() : page.prefix()) + name;
