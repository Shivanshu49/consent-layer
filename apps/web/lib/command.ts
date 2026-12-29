import { hostCommand } from "@consent-layer/core/container";

/** What comes before a command's name: `pnpm consent:` in a checkout, the installed command in our image. */
export const commandPrefix = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CONSENT_CONTAINER === "1" ? `${hostCommand(env)} ` : "pnpm consent:";

/**
 * How you run a Consent Layer command, for every text that names one. The browser cannot read the
 * app's environment, so the page carries the prefix (`<html data-command-prefix>`, layout.tsx).
 */
export const command = (name: string): string =>
  (typeof document === "undefined"
    ? commandPrefix()
    : (document.documentElement.dataset.commandPrefix ?? "")) + name;
