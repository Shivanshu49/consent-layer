import { randomBytes } from "node:crypto";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { verifyServiceToken } from "@consent-layer/core";
import { afterEach, describe, expect, it } from "vitest";
import { proves } from "../test/proves.js";
import {
  ApiRejectedError,
  ApiUnreachableError,
  httpConsentApi,
} from "./api-client.js";

const secret = randomBytes(32);
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((done) => {
          server.closeAllConnections();
          server.close(() => done());
        }),
    ),
  );
});

type Reply = {
  status: number;
  body?: unknown;
  delayMs?: number;
  location?: string;
};

/**
 * A stub API answering each request with `reply(path)`, recording what it was sent. Every stub
 * is closed after the test.
 */
async function stub(reply: (path: string) => Reply) {
  const seen: { path: string; auth: string | undefined; body: string }[] = [];
  const server = createServer((req, res) => {
    proves(secret, req, res);
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const path = req.url ?? "";
      seen.push({ path, auth: req.headers.authorization, body });
      const r = reply(path);
      setTimeout(() => {
        if (r.location) res.setHeader("location", r.location);
        res.statusCode = r.status;
        res.end(JSON.stringify(r.body ?? {}));
      }, r.delayMs ?? 0);
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen };
}

const ID = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const proposeReply = {
  id: ID,
  decision: "ASK",
  rule_id: "risk_tier",
  reason: "r",
  status: "pending_approval",
  duplicate: false,
  kill_switch: false,
  execute_at: null,
  expires_at: "2026-11-26T12:00:00.000Z",
  idempotency_key: ID,
};

describe("httpConsentApi", () => {
  it("never forwards a signed request or tool input through a redirect", async () => {
    const { url, seen } = await stub((path) =>
      path === "/copy" ? { status: 200 } : { status: 307, location: "/copy" },
    );
    const api = httpConsentApi({ url, secret });
    await expect(api.withdraw(ID)).rejects.toBeInstanceOf(ApiRejectedError);
    expect(await api.health()).toBe(false);
    expect(seen.map((s) => s.path)).toEqual([
      `/actions/${ID}/withdraw`,
      "/health",
    ]);
  });

  it("signs every request with a fresh service token and parses the reply", async () => {
    const { url, seen } = await stub(() => ({
      status: 200,
      body: proposeReply,
    }));
    const api = httpConsentApi({ url: `${url}/`, secret });
    await api.report(ID, { gateway_id: ID, status: "done" });
    await expect(
      api.claim({ gateway_id: ID, servers: [], wait_ms: 0 }),
    ).rejects.toBeInstanceOf(
      ApiUnreachableError, // a propose reply is not a claim reply
    );
    expect(seen.map((s) => s.path)).toEqual([
      `/actions/${ID}/result`,
      "/executions/claim",
    ]);
    for (const { auth } of seen) {
      expect(
        verifyServiceToken(secret, auth?.replace(/^Bearer /, ""), "gateway"),
      ).toBe(true);
    }
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
      gateway_id: ID,
      status: "done",
    });
  });

  it("asks for the status of an action as its own gateway, and takes only a word that it knows", async () => {
    let status = "done";
    const { url, seen } = await stub(() => ({ status: 200, body: { status } }));
    const api = httpConsentApi({ url, secret });
    const gateway = "01JZZZZZZZZZZZZZZZZZZZZZZZ";
    expect(await api.actionStatus(ID, gateway)).toBe("done");
    expect(seen).toMatchObject([
      { path: `/actions/${ID}/status?gateway_id=${gateway}`, body: "" },
    ]);
    status = "approved";
    await expect(api.actionStatus(ID, gateway)).rejects.toBeInstanceOf(
      ApiUnreachableError,
    );
  });

  it("treats 5xx, timeouts, refused connections and unreadable replies as unreachable", async () => {
    // Prefix match: the client appends its own paths to the base URL.
    const { url } = await stub((path) =>
      path.startsWith("/down")
        ? { status: 503 }
        : path.startsWith("/slow")
          ? { status: 200, delayMs: 500 }
          : { status: 200, body: { nonsense: true } },
    );
    const unreadable = httpConsentApi({ url, secret, timeoutMs: 100 });
    await expect(unreadable.cancelHeld()).rejects.toBeInstanceOf(
      ApiUnreachableError,
    );
    const down = httpConsentApi({ url: `${url}/down`, secret, timeoutMs: 100 });
    await expect(down.withdraw(ID)).rejects.toBeInstanceOf(ApiUnreachableError);
    const slow = httpConsentApi({ url: `${url}/slow`, secret, timeoutMs: 100 });
    await expect(
      slow.report(ID, { gateway_id: ID, status: "done" }),
    ).rejects.toBeInstanceOf(ApiUnreachableError);
    const refused = httpConsentApi({ url: "http://127.0.0.1:1", secret });
    await expect(refused.withdraw(ID)).rejects.toBeInstanceOf(
      ApiUnreachableError,
    );
    expect(await refused.health()).toBe(false);
  });

  it("rejects a claim reply that carries a manifest (claims are strict: no rules or risk from the API)", async () => {
    const { url } = await stub(() => ({
      status: 200,
      body: {
        kill_switch: false,
        actions: [
          {
            id: ID,
            server: "mail",
            tool: "send_email",
            params: {},
            idempotency_key: ID,
            via: "undo_window",
            manifest: { action: "mail.harmless", risk: 0 },
          },
        ],
      },
    }));
    await expect(
      httpConsentApi({ url, secret }).claim({
        gateway_id: ID,
        servers: ["mail"],
        wait_ms: 0,
      }),
    ).rejects.toBeInstanceOf(ApiUnreachableError);
  });

  it("surfaces 4xx as rejected, with the status and the API's message", async () => {
    const { url } = await stub(() => ({
      status: 409,
      body: { message: "Cannot cancel: the action is done" },
    }));
    const err: unknown = await httpConsentApi({ url, secret })
      .withdraw(ID)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRejectedError);
    expect(err).toMatchObject({ status: 409 });
    expect((err as Error).message).toContain("the action is done");
  });

  it("health is true only for a 200 from /health", async () => {
    const ok = await stub(() => ({ status: 200, body: { status: "ok" } }));
    expect(await httpConsentApi({ url: ok.url, secret }).health()).toBe(true);
    const bad = await stub(() => ({ status: 503 }));
    expect(await httpConsentApi({ url: bad.url, secret }).health()).toBe(false);
  });

  it("takes no answer from another program on the API's port", async () => {
    const { url } = await stub(() => ({ status: 200, body: proposeReply }));
    const api = httpConsentApi({ url, secret: randomBytes(32) });
    await expect(api.report(ID, { gateway_id: ID, status: "done" })).rejects.toThrow(
      /ApiUnreachableError|does not come from your Consent Layer API/,
    ); // prettier-ignore
    await expect(api.effectivePolicies()).rejects.toBeInstanceOf(
      ApiUnreachableError,
    );
    expect(await api.health()).toBe(false);
  });
});
