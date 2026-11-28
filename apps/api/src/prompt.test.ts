import { PassThrough } from "node:stream";
import { createInterface } from "node:readline/promises";
import { describe, expect, it } from "vitest";
import { PromptAborted, askLine } from "./prompt.js";

const terminal = () => {
  const input = new PassThrough();
  const rl = createInterface({
    input,
    output: new PassThrough(),
    terminal: false,
  });
  return { input, rl };
};

describe("askLine: a question on the terminal", () => {
  it("returns the answered line", async () => {
    const { input, rl } = terminal();
    const answer = askLine(rl, "Type: ");
    input.write("approve\n");
    expect(await answer).toBe("approve");
    rl.close();
  });

  it("rejects with PromptAborted on EOF (Ctrl-D)", async () => {
    const { input, rl } = terminal();
    const answer = askLine(rl, "Type: ");
    input.end();
    await expect(answer).rejects.toBeInstanceOf(PromptAborted);
  });

  it("rejects with PromptAborted on Ctrl-C", async () => {
    const { rl } = terminal();
    const answer = askLine(rl, "Type: ");
    rl.emit("SIGINT");
    await expect(answer).rejects.toBeInstanceOf(PromptAborted);
    rl.close();
  });
});
