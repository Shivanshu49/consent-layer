import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_REGISTRY_BYTES,
  type RegistryIndex,
  type RegistryState,
  type ServerConfig,
  canonicalJson,
  openRegistry,
  readBoundedAsync,
  registryState,
} from "@consent-layer/core";
import { ulid } from "ulid";

type Log = (event: { event: string } & Record<string, unknown>) => void;

const HOUR = 3_600_000;
/** How far the clock of the registry can be ahead of ours. */
const CLOCK_SKEW = 24 * HOUR;

export interface Registry {
  state(server: string): RegistryState;
  /** Calls `changed` after a newer index arrived. Reads again every hour until `close`. */
  watch(changed: () => void): void;
  close(): void;
}

async function download(url: string, timeoutMs: number): Promise<string> {
  if (url.startsWith("file:"))
    return readBoundedAsync(fileURLToPath(url), MAX_REGISTRY_BYTES);
  // Nothing about you or your servers goes there: it is the whole file for everybody.
  const res = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_REGISTRY_BYTES) throw new Error("the file is too large");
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
  timeoutMs = 10_000,
}: {
  url: string;
  public_key: string;
  servers: readonly ServerConfig[];
  file: string;
  log: Log;
  now?: () => number;
  everyMs?: number;
  timeoutMs?: number;
}): Promise<Registry> {
  let index: RegistryIndex | undefined;
  let states = new Map<string, RegistryState>();
  /** An index that counts already, and that the disk does not have yet. */
  let unsaved: string | undefined;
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
  /** True if this one counts from now on. */
  const take = (text: string): boolean => {
    const next = openRegistry(text, public_key);
    const at = Date.parse(next.issued_at);
    if (at > now() + CLOCK_SKEW)
      throw new Error(
        "it is dated in the future. Is the clock of this computer right?",
      );
    const had = index ? Date.parse(index.issued_at) : -Infinity;
    if (at < had)
      throw new Error("it is older than the one that we have already");
    if (at === had) {
      if (canonicalJson(next) !== canonicalJson(index))
        throw new Error(
          "it has the date of the one that we have, but says something else",
        );
      return false;
    }
    use(next);
    return true;
  };
  /** The last one that this gateway, or another one with the same folder, accepted. */
  const takeSaved = async (): Promise<boolean> => {
    try {
      return take(await readBoundedAsync(file, MAX_REGISTRY_BYTES));
    } catch {
      // None yet, one of another registry, or an older one.
      return false;
    }
  };
  /** True if there is a newer index now. Never throws. */
  const read = async (): Promise<boolean> => {
    // Its error, if there is one, is for below.
    const answer = await download(url, timeoutMs).then(
      (text) => () => text,
      (err: Error) => () => {
        throw err;
      },
    );
    // Before ours: it can be newer.
    let newer = await takeSaved();
    if (newer) unsaved = undefined;
    try {
      const text = answer();
      if (take(text)) {
        newer = true;
        unsaved = text;
      }
    } catch (err) {
      const problem = err instanceof Error ? err.message : String(err);
      log({
        event: "registry_unavailable",
        level: "error",
        error: problem.slice(0, 200),
      });
    }
    if (unsaved !== undefined) {
      const temporary = `${file}.${process.pid}.${ulid()}.tmp`;
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(temporary, unsaved, { mode: 0o600 });
        await rename(temporary, file);
        unsaved = undefined;
      } catch (err) {
        await rm(temporary, { force: true }).catch(() => undefined);
        // It counts, but not after a restart. The next read tries again.
        log({
          event: "registry_not_saved",
          level: "error",
          error: String(err).slice(0, 200),
        });
      }
    }
    return newer;
  };

  await takeSaved();
  await read();

  return {
    state(server) {
      const state = states.get(server) ?? { tools: {} };
      // Why is in the log only: these words go to an approval and to the agent.
      const unclear = !index
        ? "There is no list of the registry that counts, so this tool server can be a revoked one."
        : Date.parse(index.expires_at) < now()
          ? "The registry's list is out of date, so this tool server can be a revoked one."
          : undefined;
      return unclear ? { ...state, unclear, warning: "no_list" } : state;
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
