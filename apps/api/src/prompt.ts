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
 * Ctrl-C anywhere in a run, not only at a question: readline keeps the terminal in raw mode from
 * the moment it exists, so without this Ctrl-C does nothing while a request or a wait is under
 * way. Exits 130; says whether a request may already have reached the API.
 */
export function stopOnCtrlC(
  rl: Interface,
  run: {
    posting: () => boolean;
    print: (line: string) => void;
    exit: (code: number) => void;
  },
): void {
  rl.on("SIGINT", () => {
    run.print(
      run.posting()
        ? "Stopped. A request was on its way and may have gone through: check its status."
        : "Stopped: nothing was sent.",
    );
    run.exit(ABORTED_EXIT);
  });
}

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
