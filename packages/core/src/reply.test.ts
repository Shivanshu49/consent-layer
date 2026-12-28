import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  NONCE_HEADER,
  REPLY_HEADER,
  UnprovenReplyError,
  bodyHash,
  fetchProven,
  replyProof,
} from "./reply.js";

const key = Buffer.alloc(32, 1);
const ends: (() => void)[] = [];
afterEach(() => ends.splice(0).forEach((end) => end()));

/** An API whose proof is what `proof` makes of the request that it got. */
async function api(
  proof: (nonce: string, body: string, req: IncomingMessage) => string,
  status = 200,
  reply = '{"decision":"ALLOW"}',
) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      const nonce = String(req.headers[NONCE_HEADER]);
      res.writeHead(status, {
        [REPLY_HEADER]: proof(nonce, body, req),
        location: "http://127.0.0.1:1/",
      });
      res.end(reply);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  ends.push(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/actions?a=1`;
}
const post = (url: string) =>
  fetchProven(key, url, { method: "POST", body: { risk: 2 } });
const good = {
  method: "POST",
  path: "/actions?a=1",
  body: bodyHash('{"risk":2}'),
};
const answer = '{"decision":"ALLOW"}';

describe("an answer of the API", () => {
  it("is taken with its proof", async () => {
    const url = await api((nonce) =>
      replyProof(key, { ...good, nonce }, 200, answer),
    );
    expect(await post(url)).toEqual({
      status: 200,
      ok: true,
      json: { decision: "ALLOW" },
    });
  });

  it.each<[string, (nonce: string) => string]>([
    ["no proof", () => ""],
    ["another key", (nonce) => replyProof(Buffer.alloc(32, 2), { ...good, nonce }, 200, answer)],
    ["an older answer", () => replyProof(key, { ...good, nonce: "older" }, 200, answer)],
    ["the answer to another path", (nonce) => replyProof(key, { ...good, nonce, path: "/health" }, 200, answer)],
    ["the answer to another method", (nonce) => replyProof(key, { ...good, nonce, method: "GET" }, 200, answer)],
    ["the answer to changed params", (nonce) => replyProof(key, { ...good, nonce, body: bodyHash('{"risk":0}') }, 200, answer)],
    ["an answer from an API that read no params", (nonce) => replyProof(key, { ...good, nonce, body: null }, 200, answer)],
    ["another status", (nonce) => replyProof(key, { ...good, nonce }, 201, answer)],
    ["another text", (nonce) => replyProof(key, { ...good, nonce }, 200, '{"decision":"ASK"}')],
  ])("is refused with %s", async (_what, proof) => {
    await expect(post(await api(proof))).rejects.toThrow(UnprovenReplyError);
  }); // prettier-ignore

  it("can refuse a body that it did not read, and is no JSON then", async () => {
    const url = await api(
      (nonce) =>
        replyProof(key, { ...good, nonce, body: null }, 413, "too large"),
      413,
      "too large",
    );
    expect(await post(url)).toEqual({
      status: 413,
      ok: false,
      json: undefined,
    });
  });

  it("is never a redirect", async () => {
    const url = await api(
      (nonce) => replyProof(key, { ...good, nonce }, 307, answer),
      307,
    );
    expect(await post(url)).toMatchObject({ status: 307, ok: false });
  });
});
