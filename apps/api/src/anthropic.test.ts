import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PolicyCompiler } from "./policy-compiler.js";

const sentence = "Delay all Gmail sends";
const policy = {
  id: "team-mail",
  action: "gmail.send",
  effect: "delay",
  when: [],
};
const text = (value: unknown) => ({
  type: "text",
  text: JSON.stringify(value),
});
const transport = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_MODEL", "test-model");
  vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-key");
  vi.stubGlobal("fetch", transport.mockReset());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("uses the official SDK with a strict schema and only the sentence as user input", async () => {
  transport.mockResolvedValue(
    Response.json({
      stop_reason: "end_turn",
      content: [text({ policy })],
    }),
  );
  const result = await new PolicyCompiler().compile({ sentence });
  expect(result.policy).toEqual(policy);
  expect(result.read_back).toContain('Delay "gmail.send" without conditions.');
  const outbound = new Request(...transport.mock.calls[0]!);
  expect(outbound.url).toBe("https://api.anthropic.com/v1/messages");
  expect(outbound.redirect).toBe("error");
  expect(outbound.headers.get("authorization")).toBe("Bearer synthetic-key");
  const body = await outbound.text();
  const request: unknown = JSON.parse(body);
  expect(request).toMatchObject({
    model: "test-model",
    messages: [{ role: "user", content: sentence }],
    output_config: {
      format: {
        type: "json_schema",
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["policy"],
        },
      },
    },
  });
  expect(request).not.toHaveProperty("tools");
  expect(body).not.toContain("synthetic-key");
});

it.each(["ANTHROPIC_MODEL", "ANTHROPIC_API_KEY"])(
  "explains a missing %s without reaching the network",
  async (variable) => {
    vi.stubEnv(variable, " ");
    await expect(new PolicyCompiler().compile({ sentence })).rejects.toThrow(
      variable,
    );
    expect(transport).not.toHaveBeenCalled();
  },
);

it.each([
  ["refusal", undefined, 422],
  ["refusal", [text({ policy })], 422],
  ["max_tokens", [text({ policy })], 502],
  ["stop_sequence", [text({ policy })], 502],
  ["end_turn", [], 502],
  ["end_turn", [text({ policy: null })], 422],
  ["end_turn", [{ type: "text", text: "{" }], 502],
  ["end_turn", [text({ policy }), text({ policy })], 502],
  ["end_turn", [text({ policy, extra: true })], 502],
  ["end_turn", [text({ policy: { ...policy, when: undefined } })], 502],
])(
  "fails closed for %s and content %#",
  async (stop_reason, content, status) => {
    transport.mockResolvedValue(Response.json({ stop_reason, content }));
    await expect(
      new PolicyCompiler().compile({ sentence }),
    ).rejects.toMatchObject({ status });
  },
);

it("does not retry a failure or expose the provider error body", async () => {
  transport.mockImplementation(() =>
    Promise.resolve(
      Response.json({ error: { message: sentence } }, { status: 500 }),
    ),
  );
  const result = new PolicyCompiler().compile({ sentence });
  await expect(result).rejects.toMatchObject({ status: 503 });
  await expect(result).rejects.not.toThrow(sentence);
  expect(transport).toHaveBeenCalledTimes(1);
});
