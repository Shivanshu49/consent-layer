import { createHash, createHmac } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PROVENANCES, Ulid, canonicalJson } from "@consent-layer/core";
import { ulid } from "ulid";
import { z } from "zod";

/**
 * What this gateway itself proposed and the API is holding. A claimed action runs only if it is
 * in here and matches: anything else is forged (proposed with the gateway's secret by someone
 * else) or unknown.
 */
export const ProposalRecordSchema = z.strictObject({
  id: Ulid,
  server: z.string().min(1).max(200),
  tool: z.string().min(1).max(200),
  /** HMAC of the canonical params: the claimed ones must be exactly these. */
  params_hmac: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** Only in records of v0.2 and older: a plain hash, which can be tested against guesses. */
  params_sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** The tool's definition that the agent saw. Older records have none. */
  tool_hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** trustKeys() of the call. */
  trust_keys: z
    .array(z.string().regex(/^[\w-]{43}$/))
    .max(2)
    .optional(),
  provenance: z.enum(PROVENANCES),
  provenance_detail: z.string().max(1000).optional(),
  status: z.enum(["staged", "pending_approval"]),
  /** Local clock, epoch ms: the undo window is measured from here, not from the API's word. */
  proposed_at: z.int(),
  /** After this it can no longer come due; the record is dropped. */
  keep_until: z.int(),
});
export type ProposalRecord = z.infer<typeof ProposalRecordSchema>;

/** `derivedKey(service secret, PROPOSALS_KEY)`. */
export const PROPOSALS_KEY = "proposals/v1";
export const hashParams = (params: Record<string, unknown>, key: Buffer) =>
  createHmac("sha256", key).update(canonicalJson(params)).digest("hex");

export const sameParams = (
  record: ProposalRecord,
  params: Record<string, unknown>,
  key: Buffer,
): boolean =>
  record.params_hmac !== undefined
    ? record.params_hmac === hashParams(params, key)
    : record.params_sha256 ===
      createHash("sha256").update(canonicalJson(params)).digest("hex");

export interface ProposalStore {
  get(id: string): ProposalRecord | undefined;
  /** false (and nothing stored) when full: the action then must not be held. */
  put(record: ProposalRecord): Promise<boolean>;
  delete(id: string): Promise<void>;
}

type Log = (event: { event: string } & Record<string, unknown>) => void;
export const MAX_PROPOSALS = 10_000;

/** Kept in memory and, when given a file, rewritten atomically (0600) on every change. */
class Store implements ProposalStore {
  private readonly records = new Map<string, ProposalRecord>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string | undefined,
    private readonly max: number,
    private readonly now: () => number,
  ) {}

  async load(log: Log): Promise<void> {
    if (!this.file) return;
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    let raw: unknown = [];
    try {
      raw = JSON.parse(await readFile(this.file, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        // Unreadable: the actions in it can no longer run (fail closed), and we say so.
        log({
          event: "proposal_store_unreadable",
          level: "error",
          file: this.file,
        });
      }
    }
    const parsed = z.array(ProposalRecordSchema).safeParse(raw);
    for (const record of parsed.success ? parsed.data : [])
      this.records.set(record.id, record);
    this.prune();
    await this.write();
  }

  get(id: string): ProposalRecord | undefined {
    const record = this.records.get(id);
    return record && record.keep_until >= this.now() ? record : undefined;
  }

  put(record: ProposalRecord): Promise<boolean> {
    return this.serial(async () => {
      this.prune();
      if (this.records.size >= this.max) return false;
      this.records.set(record.id, record);
      await this.write();
      return true;
    });
  }

  delete(id: string): Promise<void> {
    return this.serial(async () => {
      if (this.records.delete(id)) await this.write();
    });
  }

  private prune(): void {
    const now = this.now();
    for (const [id, record] of this.records)
      if (record.keep_until < now) this.records.delete(id);
  }

  private async write(): Promise<void> {
    if (!this.file) return;
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify([...this.records.values()]), {
      mode: 0o600,
    });
    await rename(tmp, this.file);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

export function memoryProposalStore(
  max = MAX_PROPOSALS,
  now: () => number = Date.now,
): ProposalStore {
  return new Store(undefined, max, now);
}

export async function openProposalStore(
  file: string,
  log: Log,
  max = MAX_PROPOSALS,
  now: () => number = Date.now,
): Promise<ProposalStore> {
  const store = new Store(file, max, now);
  await store.load(log);
  return store;
}

/**
 * This gateway's id, kept in `state_dir` so it survives restarts: the API hands an action only to
 * the gateway that proposed it.
 */
export async function loadGatewayId(stateDir: string): Promise<string> {
  const file = join(stateDir, "gateway-id");
  try {
    const id = (await readFile(file, "utf8")).trim();
    if (Ulid.safeParse(id).success) return id;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const id = ulid();
  await writeFile(file, `${id}\n`, { mode: 0o600 });
  return id;
}
