import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { proves } from "../../../packages/gateway/test/proves.js";
import { confirmPasskey } from "./enroll.js";
import { PromptAborted } from "@consent-layer/core";

// An enrolment whose passkey has arrived: the terminal is asked whether to activate it.
const posts: string[] = [];
let base = "";
const serviceSecret = randomBytes(32);
const server = createServer((req, res) => {
  proves(serviceSecret, req, res);
  res.setHeader("content-type", "application/json");
  if (req.method === "POST") posts.push(req.url ?? "");
  res.end(
    JSON.stringify(
      req.method === "GET"
        ? {
            status: "registered",
            activate_by: "2026-11-28T10:10:00.000Z",
            passkey: {
              id: "pk1",
              credential: "0123456789abcdef",
              name: null,
              aaguid: "fbfc3007-154e-4ecc-8c0b-6e020557d7bd",
              provider: "iCloud Keychain",
              device_type: "multiDevice",
              backed_up: true,
              transports: ["internal"],
              created_at: "2026-11-28T10:00:00.000Z",
              activated_at: null,
              channel: "desktop",
              device_key: null,
            },
          }
        : {},
    ),
  );
});
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));

describe("consent:enroll: Ctrl-C or EOF at the activation question", () => {
  it("neither activates nor discards: it stops with PromptAborted", async () => {
    await expect(
      confirmPasskey({
        apiUrl: base,
        approverSecret: randomBytes(32),
        serviceSecret,
        id: "enr1",
        ask: () => Promise.reject(new PromptAborted()),
        print: () => undefined,
      }),
    ).rejects.toBeInstanceOf(PromptAborted);
    expect(posts).toEqual([]);
  });
});
