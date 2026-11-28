import { PassThrough } from "node:stream";
import { createInterface } from "node:readline/promises";
import { describe, expect, it } from "vitest";
import { PromptAborted, askLine, stopOnCtrlC } from "./prompt.js";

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

describe("stopOnCtrlC: Ctrl-C at any point of a run", () => {
  const run = (posting: boolean) => {
    const { rl } = terminal();
    const printed: string[] = [];
    let code: number | undefined;
    stopOnCtrlC(rl, {
      posting: () => posting,
      print: (line) => printed.push(line),
      exit: (c) => (code = c),
    });
    rl.emit("SIGINT");
    rl.close();
    return { printed, code };
  };

  it("exits 130 and says nothing was sent when no request was on its way", () => {
    expect(run(false)).toEqual({
      printed: ["Stopped: nothing was sent."],
      code: 130,
    });
  });

  it("says a request on its way may have gone through", () => {
    expect(run(true)).toEqual({
      printed: [
        "Stopped. A request was on its way and may have gone through: check its status.",
      ],
      code: 130,
    });
  });
});
