// Browser-safe: the approvals app loads this too.

/**
 * Whether this is one of our own container images. Only their Dockerfiles set CONSENT_CONTAINER (to
 * 1): no host command, `.env.example` or instruction does. Any other value is refused.
 */
export function inContainer(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.CONSENT_CONTAINER;
  if (value !== undefined && value !== "1")
    throw new Error(
      "CONSENT_CONTAINER is only for Consent Layer's own container images: unset it",
    );
  return value === "1";
}

const DEFAULT_COMMAND = "~/.config/consent-layer/bin/consent-layer";
/** A path as core's shellPath writes it, plain or in single quotes: people paste it into a shell. */
const PLAIN = /^~?\/(?:[\w@%+=:,.-]+\/)*consent-layer\/bin\/consent-layer$/;
const QUOTED =
  /^'\/(?:[^'\p{Cc}\p{Cf}]|'\\'')*\/consent-layer\/bin\/consent-layer'$/u;

/**
 * The installed command on your machine, as a message in a container names it: the container cannot
 * see where it is. CONSENT_HOST_COMMAND says so if your key directory is not the default one.
 */
export function hostCommand(env: NodeJS.ProcessEnv): string {
  const given = env.CONSENT_HOST_COMMAND;
  return given && (PLAIN.test(given) || QUOTED.test(given))
    ? given
    : DEFAULT_COMMAND;
}
