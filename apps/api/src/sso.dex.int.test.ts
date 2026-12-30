import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  GenericContainer,
  type StartedTestContainer,
  Wait,
} from "testcontainers";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Browser } from "../test/browser.js";
import { type TestApi, WEB_ORIGIN, startTestApi } from "../test/harness.js";

// Sign-in with a real provider: Dex, in a container, with its own login page.

const DEX =
  "ghcr.io/dexidp/dex@sha256:65b72ca0f4b0bf6d4ada84ec21da8851782563404ac7b8f926923d27ceced9ab";
/** bcrypt of "password", from Dex's own example. */
const HASH = "$2a$10$2b2cU8CPhOTaGrs1HRQuAueS7JTT5ZHsHSzYiFPm1leZck7Mc8T4W";

let t: TestApi;
let dex: StartedTestContainer;
beforeAll(async () => {
  // The provider's address is part of each token, so its port must be known before it starts.
  const free = createServer().listen(0, "127.0.0.1");
  await new Promise((done) => free.once("listening", done));
  const { port } = free.address() as AddressInfo;
  await new Promise((done) => free.close(done));
  const issuer = `http://127.0.0.1:${port}/dex`;
  dex = await new GenericContainer(DEX)
    .withCopyContentToContainer([
      {
        target: "/etc/dex/test.json",
        content: JSON.stringify({
          issuer,
          storage: { type: "memory" },
          web: { http: "0.0.0.0:5556" },
          oauth2: { skipApprovalScreen: true },
          enablePasswordDB: true,
          staticPasswords: ["asha", "eve"].map((name) => ({
            email: `${name}@example.com`,
            hash: HASH,
            username: name,
            userID: `id-${name}`,
          })),
          staticClients: [
            {
              id: "consent",
              secret: "s3cr3t",
              name: "Consent Layer",
              redirectURIs: [`${WEB_ORIGIN}/api/auth/sso/callback`],
            },
          ],
        }),
      },
    ])
    .withCommand(["dex", "serve", "/etc/dex/test.json"])
    .withExposedPorts({ container: 5556, host: port })
    .withWaitStrategy(
      Wait.forHttp("/dex/.well-known/openid-configuration", 5556),
    )
    .start();
  t = await startTestApi({
    env: {
      sso: {
        issuer,
        client_id: "consent",
        client_secret: "s3cr3t",
        name: "Dex",
      },
    },
    ssoOptions: { insecure: true },
  });
}, 120_000);
afterAll(async () => {
  await t?.close();
  await dex?.stop();
});

/** What a person does on Dex's pages. Returns where Dex sends the browser back to. */
async function login(start: string, email: string): Promise<string> {
  let url = start;
  for (let step = 0; step < 6; step++) {
    if (url.startsWith(WEB_ORIGIN)) return url;
    const form = url.includes("/auth/local/login");
    const res = await fetch(url, {
      redirect: "manual",
      ...(form
        ? {
            method: "POST",
            body: new URLSearchParams({ login: email, password: "password" }),
          }
        : {}),
    });
    url = new URL(res.headers.get("location") ?? "", url).toString();
  }
  throw new Error("Dex did not send the browser back");
}

it("signs in the person whom the owner added, and nobody else", async () => {
  await t.reset();
  await t.user("POST", "/team", { name: "Example" });
  await t.user("POST", "/team/members", {
    name: "Asha",
    email: "asha@example.com",
    role: "auditor",
  });
  const signIn = async (email: string) => {
    const browser = new Browser(t.base);
    const { body } = await browser.fetch("POST", "/auth/sso/start", {});
    const back = new URL(await login((body as { url: string }).url, email));
    await browser.fetch("GET", `${back.pathname.slice(4)}${back.search}`);
    return {
      to: browser.location,
      status: (await browser.fetch("GET", "/actions")).status,
    };
  };
  expect(await signIn("asha@example.com")).toEqual({
    to: `${WEB_ORIGIN}/`,
    status: 200,
  });
  expect(await signIn("eve@example.com")).toEqual({
    to: `${WEB_ORIGIN}/sign-in?sso=unknown`,
    status: 401,
  });
});
