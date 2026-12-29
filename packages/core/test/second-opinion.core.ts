/** Every function of core that the daemon has too. */
import { vi } from "vitest";
import { decideArgs, second } from "./second-opinion.js";

type Any = (...args: never[]) => unknown;
/** `module` with these functions wrapped. */
const wrap = <M extends object>(
  module: M,
  ...names: (keyof M & string)[]
): M => ({
  ...module,
  ...Object.fromEntries(names.map((n) => [n, second(n, module[n] as Any)])),
});

vi.mock("../src/decide.js", async (original) => {
  const it = await original<typeof import("../src/decide.js")>();
  return { ...it, decide: second("decide", it.decide, decideArgs) };
});
vi.mock("../src/protected-commands.js", async (original) =>
  wrap(
    await original<typeof import("../src/protected-commands.js")>(),
    "checkProtectedCommand",
  ),
);
vi.mock("../src/protected-paths.js", async (original) => {
  const it = await original<typeof import("../src/protected-paths.js")>();
  return {
    ...it,
    findProtectedPath: second(
      "findProtectedPath",
      it.findProtectedPath,
      (params, spec, risk) => [params, spec, risk],
    ),
  };
});
vi.mock("../src/policy.js", async (original) =>
  wrap(
    await original<typeof import("../src/policy.js")>(),
    ...(["evaluatePolicy", "matchesAction", "normalizeText"] as const),
    ...(["parseAmount", "splitList"] as const),
  ),
);
vi.mock("../src/tool-name.js", async (original) =>
  wrap(
    await original<typeof import("../src/tool-name.js")>(),
    ...(["inferRisk", "runsCommands", "tokenize"] as const),
  ),
);
vi.mock("../src/manifest.js", async (original) =>
  wrap(
    await original<typeof import("../src/manifest.js")>(),
    ...(["actionId", "manifestForCall", "resolveManifest"] as const),
    "toolAction",
  ),
);
vi.mock("../src/settle-manifest.js", async (original) =>
  wrap(
    await original<typeof import("../src/settle-manifest.js")>(),
    ...(["manifestOf", "settleManifest"] as const),
  ),
);
vi.mock("../src/canonical-json.js", async (original) =>
  wrap(
    await original<typeof import("../src/canonical-json.js")>(),
    "canonicalJson",
  ),
);
vi.mock("../src/trust.js", async (original) => {
  const it = await original<typeof import("../src/trust.js")>();
  return {
    ...it,
    trustKeys: second("trustKeys", it.trustKeys, (secret, call, domains) => [
      secret.toString("base64"),
      call,
      domains,
    ]),
  };
});
vi.mock("../src/secrets.js", async (original) =>
  wrap(
    await original<typeof import("../src/secrets.js")>(),
    ...(["looksLikeCredential", "secretsInConfig"] as const),
  ),
);
vi.mock("../src/api.js", async (original) =>
  wrap(await original<typeof import("../src/api.js")>(), "toolHash"),
);
vi.mock("../src/gateway-config.js", async (original) => {
  const it = await original<typeof import("../src/gateway-config.js")>();
  const schema = it.GatewayConfigSchema;
  const valid = second("validConfig", (raw: unknown) => {
    return schema.safeParse(raw).success;
  });
  const asked = Object.create(schema) as typeof schema;
  asked.safeParse = (raw, params) => {
    valid(raw);
    return schema.safeParse(raw, params);
  };
  return { ...it, GatewayConfigSchema: asked };
});
