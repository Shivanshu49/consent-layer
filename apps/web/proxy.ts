import { randomBytes } from "node:crypto";
import { signServiceToken } from "@consent-layer/core/secrets";
import { matchWebOrigin } from "@consent-layer/core/web-origins";
import { type NextRequest, NextResponse } from "next/server";
import { command } from "./lib/command";
import { type Config, loadConfig } from "./lib/config";
import {
  MAX_BODY,
  buildCsp,
  forwardHeaders,
  securityHeaders,
} from "./lib/security";

const NOT_CONFIGURED = `The approvals app is not configured. Run ${command("doctor")}.`;

const reply = (status: number, message: string, https = false) =>
  withHeaders(NextResponse.json({ message }, { status }), https);

function withHeaders(res: NextResponse, https: boolean): NextResponse {
  for (const [name, value] of Object.entries(securityHeaders(https)))
    res.headers.set(name, value);
  return res;
}

/**
 * In front of every page and `/api/*` call: the Host allowlist (DNS rebinding), then either the
 * forward to the API (allowlisted headers plus a one-minute forwarder token) or the page with a
 * fresh CSP nonce. Anything it cannot check fails closed.
 */
export function createProxy(load: () => Config, now: () => number = Date.now) {
  return (req: NextRequest): NextResponse => {
    let config: Config;
    try {
      config = load();
    } catch {
      // The reason (it can name a key file's path) is in the app's log only: this answer goes to
      // any client, before the Host check.
      return reply(503, NOT_CONFIGURED);
    }
    const origin = matchWebOrigin(req.headers.get("host"), config.webOrigins);
    if (!origin) return reply(421, "Unknown host");
    const https = origin.startsWith("https:");
    const { pathname, search } = req.nextUrl;
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      if (req.headers.has("transfer-encoding"))
        return reply(411, "Send a Content-Length", https);
      const length = req.headers.get("content-length");
      if (
        length !== null &&
        !(/^\d+$/.test(length) && Number(length) <= MAX_BODY)
      )
        return reply(413, "Body too large", https);
      // Never resolved against the API's URL: `/api//evil.com` would make that a different host
      // (with the user's cookie and a forwarder token). Only the path and query are set.
      const target = new URL(config.apiUrl);
      target.pathname = pathname.slice(4) || "/";
      target.search = search;
      if (target.origin !== config.apiUrl.origin)
        return reply(400, "Bad path", https);
      const token = signServiceToken(config.forwarderKey, "forwarder", now());
      return withHeaders(
        NextResponse.rewrite(target, {
          request: { headers: forwardHeaders(req.headers, token) },
        }),
        https,
      );
    }
    const nonce = randomBytes(16).toString("base64");
    const csp = buildCsp(nonce, {
      dev: process.env.NODE_ENV === "development",
      https,
    });
    const headers = new Headers(req.headers);
    // Next reads the nonce from these: a client's own must never reach it.
    headers.delete("x-nonce");
    headers.delete("content-security-policy");
    headers.set("x-nonce", nonce);
    headers.set("content-security-policy", csp);
    const res = NextResponse.next({ request: { headers } });
    res.headers.set("content-security-policy", csp);
    return withHeaders(res, https);
  };
}

// Loaded once (a failure too): restart the app after changing its settings or rotating the key.
let loaded: { config: Config } | { error: Error } | undefined;
function cachedConfig(): Config {
  if (!loaded) {
    try {
      loaded = { config: loadConfig(process.env) };
    } catch (err) {
      loaded = { error: err instanceof Error ? err : new Error(String(err)) };
      // The same format as the gateway and the API.
      const line = {
        ts: new Date().toISOString(),
        level: "error",
        event: "web_not_configured",
        message: loaded.error.message,
      };
      console.error(JSON.stringify(line));
    }
  }
  if ("error" in loaded) throw loaded.error;
  return loaded.config;
}

export const proxy = createProxy(cachedConfig);

export const config = {
  // Static build output is public and immutable: no host check or CSP needed there.
  matcher: ["/((?!_next/static|_next/image).*)"],
};
