import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ulid } from "ulid";
import { z } from "zod";

/**
 * The definitions that the API said you know, for each server: tool name to hash. Only for the
 * time when the API cannot be asked; the API's answer always replaces it. One file for each
 * server, so two gateways with one `state_dir` never drop each other's servers.
 */
const Pins = z.record(z.string(), z.string());

export interface ToolPins {
  /** Undefined: this server was never seen. */
  get(server: string): Readonly<Record<string, string>> | undefined;
  set(server: string, tools: Record<string, string>): Promise<void>;
}

type Log = (event: { event: string } & Record<string, unknown>) => void;

/** In memory, and in the folder `dir` (each file 0600, replaced as a whole) if there is one. */
export async function openToolPins(
  dir?: string,
  log: Log = () => undefined,
): Promise<ToolPins> {
  const pins = new Map<string, z.infer<typeof Pins>>();
  /** The folder is there but cannot be read: no tool of any server counts as known. */
  let unreadable = false;
  const files = dir
    ? await readdir(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") {
          unreadable = true;
          log({ event: "tool_pins_unreadable", level: "error", file: dir });
        }
        return [];
      })
    : [];
  for (const file of files) {
    const [, server] = /^([a-z][a-z0-9-]*)\.json$/.exec(file) ?? [];
    if (!dir || !server) continue;
    try {
      const text = await readFile(join(dir, file), "utf8");
      pins.set(server, Pins.parse(JSON.parse(text)));
    } catch {
      pins.set(server, {});
      log({ event: "tool_pins_unreadable", level: "error", file });
    }
  }
  let queue: Promise<unknown> = Promise.resolve();
  return {
    get: (server) => pins.get(server) ?? (unreadable ? {} : undefined),
    set: (server, tools) => {
      pins.set(server, tools);
      if (!dir) return Promise.resolve();
      const text = JSON.stringify(tools);
      const write = queue.then(async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const next = join(dir, `.${server}.${process.pid}.${ulid()}.tmp`);
        await writeFile(next, text, { mode: 0o600 });
        await rename(next, join(dir, `${server}.json`));
      });
      queue = write.catch(() => undefined);
      return write;
    },
  };
}
