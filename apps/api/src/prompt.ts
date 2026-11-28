import type { Interface } from "node:readline/promises";

/** Ctrl-C or EOF (Ctrl-D) at a prompt: the CLI sends nothing and exits 130. */
export class PromptAborted extends Error {
  constructor() {
    super("Stopped at the prompt");
  }
}

/** Exit code for a prompt stopped with Ctrl-C or EOF, as a shell reports SIGINT. */
export const ABORTED_EXIT = 130;

/**
 * Asks one question. Ctrl-C (readline's SIGINT, which otherwise only pauses the stream and lets
 * the process end with exit code 0) and EOF reject with PromptAborted, never with an answer.
 */
export async function askLine(
  rl: Interface,
  question: string,
): Promise<string> {
  const stop = new AbortController();
  const abort = () => stop.abort();
  rl.on("SIGINT", abort);
  rl.on("close", abort);
  try {
    return await rl.question(question, { signal: stop.signal });
  } catch {
    throw new PromptAborted();
  } finally {
    rl.off("SIGINT", abort);
    rl.off("close", abort);
  }
}
