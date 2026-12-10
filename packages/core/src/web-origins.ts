import { isIP } from "node:net";

/**
 * The approvals app's origins (`CONSENT_WEB_ORIGINS`, comma-separated). A passkey is bound to one
 * RP ID, a hostname that is never an IP address, so every origin shares one hostname. Plain http
 * only on localhost, which browsers treat as a secure context.
 */
export function parseWebOrigins(value: string | undefined): {
  webOrigins: string[];
  rpId: string;
} {
  const raw = (value ?? "http://localhost:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (raw.length === 0)
    throw new Error("CONSENT_WEB_ORIGINS must list at least one origin");
  const urls = raw.map((origin) => {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new Error("CONSENT_WEB_ORIGINS: each entry must be a URL");
    }
    if (url.pathname !== "/" || url.search || url.hash || url.username)
      throw new Error(
        "CONSENT_WEB_ORIGINS: each entry must be an origin (scheme, host, port), without a path",
      );
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host))
      throw new Error(
        "CONSENT_WEB_ORIGINS: the hostname must be a name, not an IP address (passkeys need one); use localhost",
      );
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && host === "localhost")
    )
      throw new Error(
        "CONSENT_WEB_ORIGINS: use https (plain http only for localhost)",
      );
    return url;
  });
  const hosts = new Set(urls.map((u) => u.hostname));
  if (hosts.size !== 1)
    throw new Error(
      "CONSENT_WEB_ORIGINS: all origins must share one hostname (a passkey is bound to one)",
    );
  return { webOrigins: urls.map((u) => u.origin), rpId: urls[0]!.hostname };
}

/**
 * The configured origin a `Host` header names (case-insensitive; a scheme's default port may be
 * given or left out), or undefined. Only an exact host and port count: another port, an IP, a
 * trailing dot or anything with more than a host in it names no origin.
 */
export function matchWebOrigin(
  host: string | null | undefined,
  webOrigins: readonly string[],
): string | undefined {
  if (!host || !/^[A-Za-z0-9.:[\]-]+$/.test(host)) return undefined;
  return webOrigins.find((origin) => {
    const url = new URL(origin);
    try {
      return new URL(`${url.protocol}//${host}`).host === url.host;
    } catch {
      return false;
    }
  });
}
