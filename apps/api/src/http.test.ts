import { ForbiddenException } from "@nestjs/common";
import type { ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  Effect,
  type ScopedRequest,
  Scopes,
  StepUp,
  TokenGuard,
  csrfOk,
  requestLog,
  sameOrigin,
} from "./http.js";

const ORIGINS = ["http://localhost:3000"];
const good: Record<string, string | string[]> = {
  origin: "http://localhost:3000",
  "x-consent-csrf": "1",
  "sec-fetch-site": "same-origin",
};
const without = (name: string) =>
  Object.fromEntries(Object.entries(good).filter(([k]) => k !== name));

describe("csrfOk (requests authenticated by the session cookie)", () => {
  it("lets reads through: they change nothing", () => {
    expect(csrfOk("GET", {}, ORIGINS)).toBe(true);
    expect(csrfOk("HEAD", {}, ORIGINS)).toBe(true);
  });

  it("needs the app's own origin and the custom header on anything else", () => {
    expect(csrfOk("POST", good, ORIGINS)).toBe(true);
    // Older browsers send no Sec-Fetch-Site: Origin and the header still decide.
    expect(csrfOk("POST", without("sec-fetch-site"), ORIGINS)).toBe(true);
  });

  it("refuses a missing or foreign origin, Origin: null, cross-site fetches and no header", () => {
    for (const headers of [
      without("origin"),
      without("x-consent-csrf"),
      { ...good, origin: "null" },
      { ...good, origin: "http://evil.com" },
      { ...good, origin: "http://localhost:3001" },
      { ...good, "sec-fetch-site": "cross-site" },
      { ...good, "sec-fetch-site": "same-site" },
      { ...good, "x-consent-csrf": "0" },
      { ...good, origin: ["http://localhost:3000", "http://evil.com"] },
    ])
      expect(csrfOk("POST", headers, ORIGINS)).toBe(false);
  });
});

describe("sameOrigin (the GET that starts a sign-in without a session)", () => {
  it("lets the app's own page through, and other clients that name the app's origin", () => {
    expect(sameOrigin({ "sec-fetch-site": "same-origin" }, ORIGINS)).toBe(true);
    expect(sameOrigin({ origin: "http://localhost:3000" }, ORIGINS)).toBe(true);
    expect(
      sameOrigin(
        { "sec-fetch-site": "same-origin", origin: "http://localhost:3000" },
        ORIGINS,
      ),
    ).toBe(true);
  });

  it("refuses other web pages (an <img>, a fetch) and requests that say nothing", () => {
    for (const headers of [
      {},
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "none" },
      { "sec-fetch-site": ["same-origin", "same-origin"] },
      { origin: "http://evil.com" },
      { origin: "null" },
      { origin: "http://localhost:3001" },
      { origin: ["http://localhost:3000"] },
      { "sec-fetch-site": "same-origin", origin: "http://evil.com" },
      { "sec-fetch-site": "cross-site", origin: "http://localhost:3000" },
    ])
      expect(sameOrigin(headers, ORIGINS), JSON.stringify(headers)).toBe(false);
  });
});

class Routes {
  @Scopes("approver")
  unclassified() {}

  @Scopes("approver")
  @Effect("tightens")
  tightens() {}

  @Scopes("approver")
  @StepUp({ op: "approve", target: () => "x", shown: true })
  loosens() {}
}

describe("TokenGuard: which approver routes a browser session may call", () => {
  const session = { sessionId: "s1", userId: "owner", role: "owner" as const };
  const guard = new TokenGuard(
    { gateway: Buffer.alloc(32, 1), approver: Buffer.alloc(32, 2) },
    new Reflector(),
    () => Promise.resolve(session),
    ORIGINS,
  );
  const run = (
    name: keyof Routes,
    req: Partial<ScopedRequest> = {},
    activeGuard = guard,
  ) => {
    const request: ScopedRequest = { method: "POST", headers: good, ...req };
    const context = {
      // Only its metadata is read; it is never called.
      // eslint-disable-next-line @typescript-eslint/unbound-method
      getHandler: () => Routes.prototype[name],
      getClass: () => Routes,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    return { request, result: activeGuard.canActivate(context) };
  };

  it("refuses an approver route nobody classified (fail closed)", async () => {
    await expect(run("unclassified").result).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it("lets a classified one through and records the session as how", async () => {
    const { request, result } = run("tightens");
    await expect(result).resolves.toBe(true);
    expect(request.consentVia).toEqual({ via: "session" });
  });

  it("refuses a passkey approval when the verifier returns no hash", async () => {
    const noHash = new TokenGuard(
      { gateway: Buffer.alloc(32, 1), approver: Buffer.alloc(32, 2) },
      new Reflector(),
      () => Promise.resolve(session),
      ORIGINS,
      {
        verify: () =>
          Promise.resolve({
            via: {
              via: "passkey",
              channel: "phone",
              device: "d",
              credential: "c",
            },
            contentHash: null,
            device: { passkeyId: "phone", fingerprint: "fingerprint" },
          }),
      },
    );
    await expect(run("loosens", {}, noHash).result).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it("asks a @StepUp route for a proof (none configured here: refused)", async () => {
    await expect(run("loosens").result).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});

describe("requestLog", () => {
  it("logs one line per request: method, path, status, duration; never the query or the body", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = requestLog((line) => lines.push(line));
    const server = createServer((req, res) =>
      log(req, res, () => {
        res.statusCode = 400;
        res.end("{}");
      }),
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/auth/passkey/generate-register-options?context=handle-secret`,
        { method: "POST", body: "body-secret" },
      );
      await res.text();
      await expect.poll(() => lines.length).toBe(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(JSON.stringify(lines)).not.toMatch(/secret/);
    const entry = lines[0]!;
    expect(entry).toEqual({
      event: "request",
      method: "POST",
      path: "/auth/passkey/generate-register-options",
      status: 400,
      ms: expect.any(Number) as number,
    });
  });

  it("names the action that a request proposes, and nothing else of the body", () => {
    const lines: Record<string, unknown>[] = [];
    const log = requestLog((line) => lines.push(line));
    const id = "01JABCDEFGHJKMNPQRSTVWXYZ0";
    for (const [url, body] of [
      ["/actions", { id, params: { to: "secret" } }],
      ["/actions", { id: "secret" }],
      ["/tools", { id }],
    ] as const) {
      const res = new EventEmitter();
      const req = { method: "POST", url, body };
      log(req as never, res as never, () => undefined);
      res.emit("close");
    }
    expect(lines.map((line) => line.id)).toEqual([id, undefined, undefined]);
    expect(JSON.stringify(lines)).not.toContain("secret");
  });
});
