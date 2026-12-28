import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Ulid } from "@consent-layer/core";
import { ulid } from "ulid";
import { z } from "zod";
import {
  BufferEntrySchema,
  DEFAULT_BUFFER_LIMITS,
  type BufferEntry,
} from "./offline-buffer.js";

const DAY = 86_400_000;
const value = z.object({ value: z.string() });

/** Each hook is a separate process. SQLite serializes concurrent invocations and retries. */
export class HookState {
  private readonly db: DatabaseSync;
  readonly gatewayId: string;

  constructor(stateDir: string, name: "claude-code" | "sdk" = "claude-code") {
    const dir = join(stateDir, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (
      !stat.isDirectory() ||
      (process.getuid &&
        (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
    )
      throw new Error("The hook needs a private state directory.");
    this.db = new DatabaseSync(join(dir, "state.sqlite"), { timeout: 1500 });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS state (name TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER);
      CREATE INDEX IF NOT EXISTS expiry ON state(expires);
      CREATE TABLE IF NOT EXISTS backlog (id TEXT PRIMARY KEY, value TEXT NOT NULL, ready INTEGER NOT NULL);
    `);
    this.db.prepare("DELETE FROM state WHERE expires <= ?").run(Date.now());
    this.db
      .prepare("INSERT OR IGNORE INTO state(name,value) VALUES ('gateway',?)")
      .run(JSON.stringify(ulid()));
    this.gatewayId = Ulid.parse(this.get("gateway", Ulid));
  }

  get<T>(key: string, schema: z.ZodType<T>): T | undefined {
    const row = this.db
      .prepare(
        "SELECT value FROM state WHERE name=? AND (expires IS NULL OR expires>?)",
      )
      .get(key, Date.now());
    return row ? schema.parse(JSON.parse(value.parse(row).value)) : undefined;
  }

  insert(key: string, data: unknown): boolean {
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO state VALUES (?,?,?)")
        .run(key, JSON.stringify(data), Date.now() + DAY).changes === 1
    );
  }

  set(key: string, data: unknown, expires: number | null = null) {
    this.db
      .prepare("INSERT OR REPLACE INTO state VALUES (?,?,?)")
      .run(key, JSON.stringify(data), expires);
  }

  forget(key: string) {
    this.db.prepare("DELETE FROM state WHERE name=?").run(key);
  }

  /** Reserve space before permitting an offline read. A missing result becomes a failure. */
  queue(id: string, entry: BufferEntry, ready = 0) {
    const text = JSON.stringify(BufferEntrySchema.parse(entry));
    const { entries, bytes } = DEFAULT_BUFFER_LIMITS;
    const result = this.db
      .prepare(
        `
      INSERT OR REPLACE INTO backlog (id,value,ready)
      SELECT ?,?,? FROM (
        SELECT count(*) AS n, coalesce(sum(length(CAST(value AS BLOB))),0) AS bytes
        FROM backlog WHERE id<>?
      ) WHERE n < ? AND bytes+? <= ?
    `,
      )
      .run(id, text, ready, id, entries, Buffer.byteLength(text), bytes);
    if (result.changes !== 1) throw new Error("Offline log full");
  }

  pending(): BufferEntry[] {
    return this.db
      .prepare(
        "SELECT value FROM backlog WHERE ready<=? ORDER BY rowid LIMIT 100",
      )
      .all(Date.now())
      .map((row) =>
        BufferEntrySchema.parse(JSON.parse(value.parse(row).value)),
      );
  }

  sent(id: string) {
    this.db.prepare("DELETE FROM backlog WHERE id=?").run(id);
  }

  close() {
    this.db.close();
  }
}
