import {
  appendFile,
  mkdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import {
  OfflineActionSchema,
  ReportRequestSchema,
  Ulid,
} from "@consent-layer/core";
import { z } from "zod";

/** What waits on disk for the API to come back. Params only ever appear redacted. */
export const BufferEntrySchema = z.discriminatedUnion("kind", [
  /** An action the gateway decided (and maybe ran) on its own. */
  z.strictObject({ kind: z.literal("action"), action: OfflineActionSchema }),
  /** The result of an action the API knows about, which could not be reported. */
  z.strictObject({
    kind: z.literal("result"),
    id: Ulid,
    report: ReportRequestSchema,
  }),
  /** A proposal whose reply was lost: if the API recorded and held it, withdraw it. */
  z.strictObject({ kind: z.literal("withdraw"), id: Ulid }),
]);
export type BufferEntry = z.infer<typeof BufferEntrySchema>;

/** Room held for one entry, so what runs offline is always recorded. */
export interface Reservation {
  commit(entry: BufferEntry): Promise<void>;
  /** Gives the room back; a no-op after commit. */
  release(): void;
}

export interface OfflineBuffer {
  readonly entries: readonly BufferEntry[];
  /** Stores the entry; false (logged at level error) if the buffer is full. */
  add(entry: BufferEntry): Promise<boolean>;
  /**
   * Holds room for one entry of up to `bytes`, or undefined when full. Offline reads run only
   * with a reservation: a full buffer stops them instead of dropping their record.
   */
  reserve(bytes: number): Reservation | undefined;
  /**
   * Hands the pending entries to `send` until none are left. `send` returns how many it handled
   * from the front; throwing stops the drain and keeps the rest.
   */
  drain(
    send: (pending: readonly BufferEntry[]) => Promise<number>,
  ): Promise<void>;
}

export interface BufferLimits {
  entries: number;
  bytes: number;
}
export const DEFAULT_BUFFER_LIMITS: BufferLimits = {
  entries: 10_000,
  bytes: 5_000_000,
};

type Log = (event: { event: string } & Record<string, unknown>) => void;

const line = (entry: BufferEntry) => `${JSON.stringify(entry)}\n`;

/**
 * Bounded queue of offline events, persisted as JSON lines in `file` (0600) when given. The bound
 * protects the disk; when it is reached, nothing more is accepted (every refusal is logged).
 */
class EventBuffer {
  readonly entries: BufferEntry[] = [];
  private bytes = 0;
  private dropped = 0;
  private reserved = { entries: 0, bytes: 0 };
  private draining = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string | undefined,
    private readonly limits: BufferLimits,
    private readonly log: Log,
  ) {}

  async load(): Promise<void> {
    if (!this.file) return;
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    let text = "";
    try {
      text = await readFile(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    let corrupt = 0;
    for (const raw of text.split("\n")) {
      if (!raw) continue;
      try {
        const entry = BufferEntrySchema.parse(JSON.parse(raw));
        if (this.fits(entry)) this.push(entry);
        else this.dropped += 1;
      } catch {
        corrupt += 1; // a half-written last line after a crash, or a hand edit
      }
    }
    if (corrupt > 0)
      this.log({
        event: "offline_buffer_corrupt",
        lines: corrupt,
        file: this.file,
      });
    if (corrupt > 0 || this.dropped > 0) await this.persist();
  }

  private fits(entry: BufferEntry): boolean {
    return this.room(Buffer.byteLength(line(entry)));
  }

  private room(bytes: number): boolean {
    return (
      this.entries.length + this.reserved.entries < this.limits.entries &&
      this.bytes + this.reserved.bytes + bytes <= this.limits.bytes
    );
  }

  private full(what: string): void {
    this.dropped += 1;
    this.log({
      event: "offline_buffer_full",
      level: "error",
      refused: what,
      refused_total: this.dropped,
      entries: this.entries.length,
      limit_entries: this.limits.entries,
      limit_bytes: this.limits.bytes,
      message:
        "Offline log full: offline reads stop until the API is reachable and the log is sent.",
    });
  }

  reserve(bytes: number): Reservation | undefined {
    if (!this.room(bytes)) {
      this.full("reservation");
      return undefined;
    }
    this.reserved.entries += 1;
    this.reserved.bytes += bytes;
    let open = true;
    const release = () => {
      if (!open) return;
      open = false;
      this.reserved.entries -= 1;
      this.reserved.bytes -= bytes;
    };
    return {
      release,
      commit: (entry) =>
        this.serial(async () => {
          if (!open) return;
          release();
          this.push(entry);
          if (this.file)
            await appendFile(this.file, line(entry), { mode: 0o600 });
        }),
    };
  }

  private push(entry: BufferEntry): void {
    this.entries.push(entry);
    this.bytes += Buffer.byteLength(line(entry));
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  add(entry: BufferEntry): Promise<boolean> {
    return this.serial(async () => {
      if (!this.fits(entry)) {
        this.full(entry.kind);
        return false;
      }
      this.push(entry);
      if (this.file) await appendFile(this.file, line(entry), { mode: 0o600 });
      return true;
    });
  }

  async drain(
    send: (pending: readonly BufferEntry[]) => Promise<number>,
  ): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.entries.length > 0) {
        // New entries only ever go on the end, so the front stays put while `send` runs.
        const handled = await send(this.entries.slice());
        if (handled <= 0) break;
        await this.serial(async () => {
          this.entries.splice(0, handled);
          await this.persist();
        });
      }
    } finally {
      this.draining = false;
    }
  }

  private async persist(): Promise<void> {
    this.bytes = this.entries.reduce(
      (n, e) => n + Buffer.byteLength(line(e)),
      0,
    );
    if (this.dropped > 0 && this.entries.length === 0) this.dropped = 0;
    if (!this.file) return;
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, this.entries.map(line).join(""), { mode: 0o600 });
    await rename(tmp, this.file);
  }
}

/** In memory only (tests, or when no state directory is configured). */
export function memoryBuffer(
  limits: BufferLimits = DEFAULT_BUFFER_LIMITS,
  log: Log = () => undefined,
): OfflineBuffer {
  return new EventBuffer(undefined, limits, log);
}

/** Loads (or creates) the buffer file; events survive a gateway restart. */
export async function openOfflineBuffer(
  file: string,
  log: Log,
  limits: BufferLimits = DEFAULT_BUFFER_LIMITS,
): Promise<OfflineBuffer> {
  const buffer = new EventBuffer(file, limits, log);
  await buffer.load();
  return buffer;
}
