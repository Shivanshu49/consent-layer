import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approverClient } from "./approver-client.js";

// An error the API sends back can quote stored data (an id, a name): the terminal prints it.
let base = "";
const server = createServer((_req, res) => {
  res.statusCode = 404;
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      message: "No passkey pk1\u001b[2A\u001b[2K\r\nActivated.\u001b[8m\u202e",
    }),
  );
});
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));

describe("approverClient", () => {
  it("makes the API's error message safe to print", async () => {
    const call = approverClient(base, randomBytes(32));
    await expect(call("GET", "/passkeys")).rejects.toThrow(
      "/passkeys failed (404): No passkey pk1Activated.",
    );
  });
});
