import { describe, expect, it } from "vitest";
import { buildCsp, forwardHeaders, securityHeaders } from "./security";

describe("buildCsp", () => {
  it("is the strict nonce policy, exactly", () => {
    expect(buildCsp("abc", { dev: false, https: false })).toBe(
      "default-src 'self'; script-src 'nonce-abc' 'strict-dynamic'; style-src 'self' 'nonce-abc'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
  });

  it("upgrades insecure requests only over https", () => {
    expect(buildCsp("n", { dev: false, https: true })).toMatch(
      /; upgrade-insecure-requests$/,
    );
    expect(buildCsp("n", { dev: false, https: false })).not.toContain(
      "upgrade-insecure-requests",
    );
  });

  it("loosens only in development: eval for React's debugging, inline styles for the dev overlay", () => {
    const dev = buildCsp("n", { dev: true, https: false });
    expect(dev).toContain(
      "script-src 'nonce-n' 'strict-dynamic' 'unsafe-eval';",
    );
    expect(dev).toContain("style-src 'self' 'nonce-n' 'unsafe-inline';");
    const prod = buildCsp("n", { dev: false, https: false });
    expect(prod).not.toContain("unsafe");
  });
});

describe("securityHeaders", () => {
  it("sets the fixed headers, and HSTS only over https", () => {
    const http = securityHeaders(false);
    expect(http).toEqual({
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-resource-policy": "same-origin",
      "permissions-policy":
        "camera=(), microphone=(), geolocation=(), payment=(), usb=(), publickey-credentials-get=(self), publickey-credentials-create=(self), clipboard-write=(self)",
    });
    expect(securityHeaders(true)).toEqual({
      ...http,
      "strict-transport-security": "max-age=63072000",
    });
  });
});

describe("forwardHeaders", () => {
  it("keeps only what the API needs from the browser, and adds the forwarder token", () => {
    const incoming = new Headers({
      accept: "application/json",
      "content-length": "12",
      "content-type": "application/json",
      cookie: "__Secure-consent.session_token=s",
      host: "localhost:3000",
      origin: "http://localhost:3000",
      "sec-fetch-site": "same-origin",
      "user-agent": "test",
      "x-consent-csrf": "1",
      "x-consent-device": "key.1.signature",
      // Never forwarded: a client could set any of these.
      authorization: "Bearer approver-token",
      "x-forwarded-host": "evil.com",
      "x-forwarded-for": "10.0.0.1",
      forwarded: "for=10.0.0.1",
      "x-real-ip": "10.0.0.1",
      "x-consent-forwarder": "forged",
      "x-anything": "x",
    });
    const out = forwardHeaders(incoming, "token");
    expect(Object.fromEntries(out)).toEqual({
      accept: "application/json",
      "content-length": "12",
      "content-type": "application/json",
      cookie: "__Secure-consent.session_token=s",
      host: "localhost:3000",
      origin: "http://localhost:3000",
      "sec-fetch-site": "same-origin",
      "user-agent": "test",
      "x-consent-csrf": "1",
      "x-consent-device": "key.1.signature",
      "x-consent-forwarder": "token",
    });
  });
});
