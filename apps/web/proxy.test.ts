import { randomBytes } from "node:crypto";
import { verifyServiceToken } from "@consent-layer/core/secrets";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "./lib/config";
import { createProxy } from "./proxy";

const NOW = 1_800_000_000_000;
const config: Config = {
  webOrigins: ["http://localhost:3000"],
  apiUrl: new URL("http://127.0.0.1:3001"),
  forwarderKey: randomBytes(32),
};
const proxy = createProxy(
  () => config,
  () => NOW,
);
const request = (
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
) =>
  new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers: { host: "localhost:3000", ...headers },
  });

describe("proxy", () => {
  it("answers only the app's own host (421 otherwise), pages and /api alike", async () => {
    for (const host of ["evil.com", "127.0.0.1:3000", "localhost:3001"])
      for (const path of ["/", "/api/kill-switch"]) {
        const res = proxy(request(path, { host }));
        expect(res.status, `${host}${path}`).toBe(421);
        expect(await res.json()).toEqual({ message: "Unknown host" });
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      }
  });

  it("serves each page with a fresh nonce in its CSP, handed to Next for its scripts", () => {
    const a = proxy(request("/"));
    const b = proxy(request("/sign-in"));
    const nonce = (res: Response) =>
      /'nonce-([^']+)'/.exec(
        res.headers.get("content-security-policy") ?? "",
      )?.[1];
    expect(nonce(a)).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(nonce(a)).not.toBe(nonce(b));
    expect(a.headers.get("x-middleware-request-x-nonce")).toBe(nonce(a));
    expect(a.headers.get("x-middleware-request-content-security-policy")).toBe(
      a.headers.get("content-security-policy"),
    );
    expect(a.headers.get("referrer-policy")).toBe("no-referrer");
    expect(a.headers.get("strict-transport-security")).toBeNull();
  });

  it("never takes a nonce or CSP from the request: its own replace them", () => {
    const res = proxy(
      request("/", {
        "x-nonce": "attacker",
        "content-security-policy": "script-src *",
      }),
    );
    const csp = res.headers.get("content-security-policy") ?? "";
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeDefined();
    expect(nonce).not.toBe("attacker");
    expect(res.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
    expect(
      res.headers.get("x-middleware-request-content-security-policy"),
    ).toBe(csp);
  });

  it("asks that no page be cached and none be framed", () => {
    const res = proxy(request("/"));
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });

  describe("in a production build", () => {
    afterEach(() => vi.unstubAllEnvs());
    it("allows no eval and no inline styles", () => {
      vi.stubEnv("NODE_ENV", "production");
      const csp = proxy(request("/")).headers.get("content-security-policy");
      expect(csp).toMatch(/^default-src 'self';/);
      expect(csp).not.toContain("'unsafe-eval'");
      expect(csp).not.toContain("'unsafe-inline'");
    });
  });

  it("forwards /api/* to the API with the forwarder token and only the allowlisted headers", () => {
    const res = proxy(
      request("/api/kill-switch?x=1", {
        cookie: "s=1",
        authorization: "Bearer t",
        "x-forwarded-host": "evil.com",
      }),
    );
    expect(res.headers.get("x-middleware-rewrite")).toBe(
      "http://127.0.0.1:3001/kill-switch?x=1",
    );
    const token = res.headers.get("x-middleware-request-x-consent-forwarder");
    expect(
      verifyServiceToken(config.forwarderKey, token, "forwarder", NOW),
    ).toBe(true);
    const forwarded = (res.headers.get("x-middleware-override-headers") ?? "")
      .split(",")
      .sort();
    expect(forwarded).toEqual(["cookie", "host", "x-consent-forwarder"]);
    expect(res.headers.get("content-security-policy")).toBeNull();
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("only ever forwards to the API: a path that looks like another host stays a path there", () => {
    for (const [path, target] of [
      ["/api//evil.com/x", "http://127.0.0.1:3001//evil.com/x"],
      ["/api/%2F%2Fevil.com/x", "http://127.0.0.1:3001/%2F%2Fevil.com/x"],
      // URL parsing turns `\` into `/` before the proxy sees it.
      ["/api/\\evil.com/x", "http://127.0.0.1:3001//evil.com/x"],
      ["/api/%5Cevil.com/x", "http://127.0.0.1:3001/%5Cevil.com/x"],
      ["/api/%5C%5Cevil.com/x", "http://127.0.0.1:3001/%5C%5Cevil.com/x"],
      ["/api", "http://127.0.0.1:3001/"],
    ]) {
      const res = proxy(request(path!));
      const rewrite = res.headers.get("x-middleware-rewrite");
      expect(rewrite, path).toBe(target);
      expect(new URL(rewrite!).origin).toBe("http://127.0.0.1:3001");
    }
  });

  it("never forwards a path that climbs out of /api: it is resolved to a page path first", () => {
    for (const path of ["/api/../auth/x", "/api/%2e%2e/auth/x"]) {
      const req = request(path);
      expect(req.nextUrl.pathname, path).toBe("/auth/x");
      const res = proxy(req);
      expect(res.headers.get("x-middleware-rewrite"), path).toBeNull();
      expect(res.headers.get("content-security-policy"), path).toMatch(
        /^default-src 'self';/,
      );
    }
  });

  it("refuses bodies it would have to cut: chunked (411) and over 128 KB (413)", async () => {
    const chunked = proxy(
      request("/api/kill-switch", { "transfer-encoding": "chunked" }, "POST"),
    );
    expect(chunked.status).toBe(411);
    for (const length of ["131073", "junk", "-1"]) {
      const res = proxy(
        request("/api/kill-switch", { "content-length": length }, "POST"),
      );
      expect(res.status, length).toBe(413);
      expect(await res.json()).toEqual({ message: "Body too large" });
    }
    const max = proxy(
      request("/api/kill-switch", { "content-length": "131072" }, "POST"),
    );
    expect(max.headers.get("x-middleware-rewrite")).toBe(
      "http://127.0.0.1:3001/kill-switch",
    );
  });

  it("fails closed with 503 when the app is not configured, without saying why (the log does)", async () => {
    const broken = createProxy(() => {
      throw new Error(
        "CONSENT_FORWARDER_SECRET_FILE: cannot read /home/someone/.config/consent-layer/forwarder.key",
      );
    });
    for (const path of ["/", "/api/kill-switch"]) {
      const res = broken(request(path));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        message:
          "The approvals app is not configured. Run pnpm consent:doctor.",
      });
    }
  });
});
