import { type IncomingHttpHeaders, request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  type TokenScope,
  readKeyFile,
  signServiceToken,
} from "@consent-layer/core/secrets";
import AxeBuilder from "@axe-core/playwright";
import { type Page, test as base, expect } from "@playwright/test";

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
 * Playwright's `test`, with every page of the context (a second tab too) recording CSP
 * violations from its first script on: read them with cspViolations(page).
 */
export const test = base.extend({
  context: async ({ context }, use) => {
    await context.addInitScript(() => {
      const w = window as unknown as Window;
      w.cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) =>
        w.cspViolations.push(
          `${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}`.trim(),
        ),
      );
    });
    await use(context);
  },
});

/** The violated directive and blocked URL of each CSP violation on the page so far. */
export function cspViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as Window).cspViolations);
}

/**
 * A passkey authenticator in this page (Chrome DevTools Protocol): it answers at once, as a
 * platform authenticator with a biometric that passes unless setVerified(false).
 */
export async function virtualAuthenticator(
  page: Page,
): Promise<{ setVerified(verified: boolean): Promise<void> }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send(
    "WebAuthn.addVirtualAuthenticator",
    {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    },
  );
  return {
    setVerified: async (isUserVerified) => {
      await cdp.send("WebAuthn.setUserVerified", {
        authenticatorId,
        isUserVerified,
      });
    },
  };
}

/** A new enrolment link, as `pnpm consent:enroll` gets it. */
export async function enrolmentLink(): Promise<{ id: string; url: string }> {
  const res = await approver("POST", "/enrollments");
  expect(res.status).toBe(200);
  return res.body as { id: string; url: string };
}

/** Adds a passkey in this page's authenticator and activates it, as the terminal would. */
export async function enrolAndActivate(page: Page): Promise<void> {
  const { id, url } = await enrolmentLink();
  await page.goto(url);
  await page.getByRole("button", { name: "Add passkey" }).click();
  await expect(
    page.getByRole("heading", { name: "Passkey added" }),
  ).toBeVisible();
  expect((await approver("POST", `/enrollments/${id}/activate`)).status).toBe(
    200,
  );
}

/** Signs in with this page's authenticator and waits for the app. */
export async function signIn(page: Page): Promise<void> {
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page).toHaveURL(/:\d+\/$/);
}

/** No WCAG 2.2 A/AA violation, in the light and the dark theme, once transitions are over. */
export async function expectAccessible(page: Page): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.evaluate(() =>
      Promise.all(document.getAnimations().map((a) => a.finished)),
    );
    const { violations } = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      violations.map(
        (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`,
      ),
      colorScheme,
    ).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: null });
}
