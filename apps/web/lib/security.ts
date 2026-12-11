/** The largest body the app forwards; past Next's buffer limit a body would arrive cut short. */
export const MAX_BODY = 128 * 1024;

/**
 * The pages' Content Security Policy: scripts only with this request's nonce (and what they load),
 * everything else from the app itself, never framed. Development adds `'unsafe-eval'` (React's
 * error overlay) and inline styles (the dev overlay); production has neither.
 */
export function buildCsp(
  nonce: string,
  { dev, https }: { dev: boolean; https: boolean },
): string {
  return [
    "default-src 'self'",
    `script-src 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' 'nonce-${nonce}'${dev ? " 'unsafe-inline'" : ""}`,
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(https ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}

/**
 * On every response the app sends: nothing cached (pages show live state), never framed (also
 * `frame-ancestors` for browsers that read the CSP), HSTS only when served over https.
 */
export function securityHeaders(https: boolean): Record<string, string> {
  return {
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy":
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), publickey-credentials-get=(self), publickey-credentials-create=(self), clipboard-write=(self)",
    ...(https ? { "strict-transport-security": "max-age=63072000" } : {}),
  };
}

/**
 * The browser's headers the API needs, and nothing else: no `Authorization` (through the app the
 * API sees a session or nothing) and no forwarded header a client made up. `host` becomes the
 * API's `x-forwarded-host` (Next's rewrite sets it), which the API checks once the token verifies.
 */
const FORWARDED = ["accept", "content-length", "content-type", "cookie", "host", "origin", "sec-fetch-site", "user-agent", "x-consent-csrf", "x-consent-device"]; // prettier-ignore

export function forwardHeaders(incoming: Headers, token: string): Headers {
  const out = new Headers();
  for (const name of FORWARDED) {
    const value = incoming.get(name);
    if (value !== null) out.set(name, value);
  }
  out.set("x-consent-forwarder", token);
  return out;
}
