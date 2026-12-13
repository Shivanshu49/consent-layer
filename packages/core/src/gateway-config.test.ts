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
