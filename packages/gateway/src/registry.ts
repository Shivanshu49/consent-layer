import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type RegistryIndex,
  type RegistryState,
  type ServerConfig,
  openRegistry,
  readBoundedAsync,
  registryState,
} from "@consent-layer/core";
import { ulid } from "ulid";

type Log = (event: { event: string } & Record<string, unknown>) => void;

const MAX_BYTES = 10_000_000;
const HOUR = 3_600_000;

export interface Registry {
  state(server: string): RegistryState;
  /** Calls `changed` after a newer index arrived. Reads again every hour until `close`. */
  watch(changed: () => void): void;
  close(): void;
}

async function download(url: string): Promise<string> {
  if (url.startsWith("file:"))
    return readBoundedAsync(fileURLToPath(url), MAX_BYTES);
  // Nothing about you or your servers goes there: it is the whole file for everybody.
  const res = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new Error("the file is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The registry of the config. It keeps the last index that it accepted in `file`, so a registry
 * that does not answer, or that somebody puts back to an older index, hides no revocation. While
 * there is none that counts, every call of every server asks.
 */
export async function loadRegistry({
  url,
  public_key,
  servers,
  file,
  log,
  now = Date.now,
  everyMs = HOUR,
}: {
  url: string;
  public_key: string;
  servers: readonly ServerConfig[];
  file: string;
  log: Log;
  now?: () => number;
  everyMs?: number;
}): Promise<Registry> {
  let index: RegistryIndex | undefined;
  let states = new Map<string, RegistryState>();
  /** Why the last try gave nothing. */
  let problem = "";
  let timer: NodeJS.Timeout | undefined;

  const use = (next: RegistryIndex) => {
    index = next;
    states = new Map(servers.map((it) => [it.name, registryState(next, it)]));
    for (const [server, state] of states) {
      if (state.revoked)
        log({
          event: "server_revoked",
          level: "error",
          server,
          reason: state.revoked,
        });
      else if (state.unclear)
        log({
          event: "server_maybe_revoked",
          level: "error",
          server,
          reason: state.unclear,
        });
      if (state.warning)
        log({
          event: "server_not_reviewed",
          level: "warn",
          server,
          warning: state.warning,
        });
    }
  };
  /** True if there is a newer index now. */
  const read = async (): Promise<boolean> => {
    try {
      const text = await download(url);
      const next = openRegistry(text, public_key);
      problem = "";
      const [is, was] = [next, index].map((it) =>
        it ? Date.parse(it.issued_at) : 0,
      ) as [number, number];
      if (is < was)
        throw new Error("it is older than the one that we have already");
      if (is === was) return false;
      const temporary = `${file}.${process.pid}.${ulid()}.tmp`;
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(temporary, text, { mode: 0o600 });
      await rename(temporary, file);
      use(next);
      return true;
    } catch (err) {
      problem = (err instanceof Error ? err.message : String(err)).slice(
        0,
        200,
      );
      log({ event: "registry_unavailable", level: "error", error: problem });
      return false;
    }
  };

  try {
    use(openRegistry(await readBoundedAsync(file, MAX_BYTES), public_key));
  } catch {
    // None yet, or one of another registry.
  }
  await read();

  return {
    state(server) {
      const state = states.get(server) ?? { tools: {} };
      const unusable = !index
        ? `The registry could not be read${problem ? ` (${problem})` : ""}.`
        : Date.parse(index.expires_at) < now()
          ? "The registry's list is out of date, so a server can be revoked without us knowing."
          : undefined;
      return unusable ? { ...state, unclear: unusable } : state;
    },
    watch(changed) {
      timer = setInterval(() => {
        void read().then((newer) => {
          if (newer) changed();
        });
      }, everyMs);
      timer.unref();
    },
    close: () => clearInterval(timer),
  };
}
