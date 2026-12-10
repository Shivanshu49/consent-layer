import { type IncomingHttpHeaders, request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  type TokenScope,
  readKeyFile,
  signServiceToken,
} from "@consent-layer/core/secrets";
import { type Page, test as base } from "@playwright/test";

/** A port free on loopback right now. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no free port")),
      );
    });
  });
}

/** A one-minute token signed with the throwaway key of that scope (what the CLI and gateway send). */
export function token(scope: TokenScope): string {
  const file = scope === "approver" ? "approver.key" : "service.key";
  const dir = process.env.E2E_CONFIG_DIR ?? "";
  return signServiceToken(readKeyFile(file, join(dir, file)), scope);
}

/** Straight to the API with the approver key, as `pnpm consent:*` does. */
export async function approver(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${process.env.E2E_API_URL}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token("approver")}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/**
 * A request to the app exactly as written: the path is sent as it is (no `..` resolved, nothing
 * re-encoded) and the Host header can be anything. Browsers and fetch() cannot do either.
 */
export function raw(
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  const port = process.env.E2E_WEB_PORT;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        headers: { host: `localhost:${port}`, ...headers },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

type Window = { cspViolations: string[] };

/**
 * Playwright's `test`, with every page recording CSP violations from its first script on: read
 * them with cspViolations(page).
 */
export const test = base.extend({
  page: async ({ page }, use) => {
    await page.addInitScript(() => {
      const w = window as unknown as Window;
      w.cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) =>
        w.cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`),
      );
    });
    await use(page);
  },
});

/** The violated directive and blocked URL of each CSP violation on the page so far. */
export function cspViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as Window).cspViolations);
}
