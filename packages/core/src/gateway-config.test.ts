import { expect, it } from "vitest";
import * as core from "./index.js";

it("shares the same configuration checks with the compiler and the gateway", () => {
  expect(core).toHaveProperty("GatewayConfigSchema");
  expect(core).toHaveProperty("HookConfigSchema");
  expect(core.GatewayConfigSchema.safeParse({}).success).toBe(false);
  expect(core.HookConfigSchema.parse({}).servers).toEqual([]);
  const servers = [{ name: "mail", command: "mail" }];
  const rule = { id: "block", action: "gmail.send", effect: "deny" };
  for (const schema of [core.GatewayConfigSchema, core.HookConfigSchema]) {
    expect(schema.parse({ servers, policies: [rule] }).policies).toEqual([
      { ...rule, when: [] },
    ]);
    expect(schema.safeParse({ servers, policies: [rule, rule] }).success).toBe(
      false,
    );
    expect(schema.safeParse({ servers, unknown: true }).success).toBe(false);
  }
});

it("takes a registry only from a place that nobody else can change on the way", () => {
  const valid = (url: string, public_key = `${"A".repeat(42)}8=`) =>
    core.GatewayConfigSchema.safeParse({
      servers: [{ name: "mail", command: "mail" }],
      registry: { url, public_key },
    }).success;
  for (const url of [
    "https://registry.example.com/index.json",
    "http://127.0.0.1:8080/index.json",
    "http://localhost/index.json",
    "file:///home/you/registry.json",
  ])
    expect(valid(url), url).toBe(true);
  for (const url of [
    "http://registry.example.com/index.json",
    "https://you:token@registry.example.com/index.json",
    "file://server/share.json",
    "file:registry.json",
    "ftp://registry.example.com/index.json",
    "registry.json",
    "",
  ])
    expect(valid(url), url).toBe(false);
  for (const key of ["", "A".repeat(44), `${"A".repeat(42)}==`])
    expect(valid("https://registry.example.com/", key), key).toBe(false);
});
