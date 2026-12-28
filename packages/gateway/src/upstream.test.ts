import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingHttpHeaders, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, type Transport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { upstream } from "./upstream.js";

const ends: (() => void)[] = [];
afterEach(() => ends.splice(0).forEach((end) => end()));

/** A remote MCP server that remembers the headers of each request. */
async function remote(redirect?: string) {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    if (redirect) return res.writeHead(307, { location: redirect }).end();
    if (req.method !== "POST") return res.writeHead(405).end();
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string };
      };
      if (id === undefined) return res.writeHead(202).end();
      const result =
        method === "initialize"
          ? {
              protocolVersion: params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "docs", version: "1" },
            }
          : { tools: [] };
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  ends.push(
    () => server.close(),
    () => server.closeAllConnections(),
  );
  return {
    seen,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
  };
}

function connect(url: string) {
  const home = mkdtempSync(join(tmpdir(), "consent-upstream-"));
  ends.push(() => rmSync(home, { recursive: true, force: true }));
  const tools = join(home, "consent-layer", "tools");
  mkdirSync(tools, { recursive: true });
  writeFileSync(join(tools, "docs.token"), "t0ken\n", { mode: 0o600 });
  const { transport, secrets } = upstream(
    {
      name: "docs",
      url,
      headers: {
        Authorization: { file: "docs.token", prefix: "Bearer " },
        "X-Team": "blue",
      },
    },
    home,
    { XDG_CONFIG_HOME: home },
  );
  expect(secrets).toEqual(["t0ken"]);
  const client = new Client({ name: "test", version: "1" });
  ends.push(() => void client.close());
  return client
    .connect((transport as () => Transport)())
    .then(() => client.listTools());
}

describe("a remote server with a token", () => {
  it("gets the headers with each request, the token from its file", async () => {
    const { seen, url } = await remote();
    await connect(url);
    expect(seen.length).toBeGreaterThan(2);
    for (const headers of seen)
      expect(headers).toMatchObject({
        authorization: "Bearer t0ken",
        "x-team": "blue",
      });
  });

  it("cannot send them to another place", async () => {
    const other = await remote();
    const { seen, url } = await remote(other.url);
    await expect(connect(url)).rejects.toThrow();
    expect(seen).toHaveLength(1);
    expect(other.seen).toEqual([]);
  });
});
