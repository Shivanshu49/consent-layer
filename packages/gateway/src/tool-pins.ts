import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ulid } from "ulid";
import { z } from "zod";

/**
 * The definitions that the API said you know, for each server: tool name to hash. Only for the
 * time when the API cannot be asked; the API's answer always replaces it.
 */
const Pins = z.record(z.string(), z.record(z.string(), z.string()));

export interface ToolPins {
  /** Undefined: this server was never seen. */
  get(server: string): Readonly<Record<string, string>> | undefined;
  set(server: string, tools: Record<string, string>): Promise<void>;
}

type Log = (event: { event: string } & Record<string, unknown>) => void;

/** In memory, and in `file` (0600, replaced as a whole) if there is one. */
export async function openToolPins(
  file?: string,
  log: Log = () => undefined,
): Promise<ToolPins> {
  let pins: z.infer<typeof Pins> = {};
  /** The file is there but cannot be read: no tool of any server counts as known. */
  let unreadable = false;
  if (file)
    try {
      pins = Pins.parse(JSON.parse(await readFile(file, "utf8")));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        unreadable = true;
        log({ event: "tool_pins_unreadable", level: "error", file });
      }
    }
  let queue: Promise<unknown> = Promise.resolve();
  return {
    get: (server) =>
      Object.hasOwn(pins, server) ? pins[server] : unreadable ? {} : undefined,
    set: (server, tools) => {
      pins = { ...pins, [server]: tools };
      if (!file) return Promise.resolve();
      const text = JSON.stringify(pins);
      const write = queue.then(async () => {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        const next = join(dirname(file), `.tools.${process.pid}.${ulid()}.tmp`);
        await writeFile(next, text, { mode: 0o600 });
        await rename(next, file);
      });
      queue = write.catch(() => undefined);
      return write;
    },
  };
}
