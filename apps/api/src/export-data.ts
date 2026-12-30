import { closeSync, openSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { safe } from "@consent-layer/core";
import { z } from "zod";
import type { Io } from "./approve.js";

const Row = z.record(z.string(), z.unknown());
const Rows = z.array(Row);
const SIGNALS = ["SIGTERM", "SIGHUP"] as const;

/**
 * `consent-layer export <new file>`: everything that the API has about you, one JSON object on
 * each line. Only reads. The file is new and only yours (0600), and it is removed if a read fails
 * or if you stop it.
 */
export async function exportData(io: Io, path: string): Promise<0 | 1> {
  const file = resolve(path);
  let out: number;
  try {
    out = openSync(file, "wx", 0o600);
  } catch (err) {
    const exists = (err as NodeJS.ErrnoException).code === "EEXIST";
    io.print(
      `Nothing was written: ${safe(file)} ${exists ? "is already there. Name a new file" : "cannot be created"}.`,
    );
    return 1;
  }
  const discard = () => rmSync(file, { force: true });
  process.once("exit", discard);
  // A closed terminal or a stopped service: end through "exit", which removes the file.
  const stop = () => process.exit(143);
  for (const signal of SIGNALS) process.once(signal, stop);
  const counts = new Map<string, number>();
  const write = (type: string, rows: Record<string, unknown>[]) => {
    for (const row of rows)
      // Not writeSync: that one can write a part and say nothing.
      writeFileSync(out, `${JSON.stringify({ type, ...row })}\n`);
    counts.set(type, (counts.get(type) ?? 0) + rows.length);
  };
  /** Reads a list that has the newest first, page by page. */
  const pages = async (type: string, list: string, limit: number) => {
    let after = "";
    for (let rows; !rows || rows.length === limit;) {
      rows = Rows.parse(await io.call("GET", `${list}?limit=${limit}${after}`));
      write(type, rows);
      after = `&after=${z.string().optional().parse(rows.at(-1)?.id)}`;
    }
  };
  try {
    await pages("action", "/actions", 200);
    for (let after: number | null = 0; after !== null;) {
      const page = z
        .object({ events: Rows, next_after: z.int().nullable() })
        .parse(await io.call("GET", `/audit?limit=500&after=${after}`));
      write("audit_event", page.events);
      after = page.next_after;
    }
    await pages("rules_revision", "/policies/revisions", 100);
    await pages("trust", "/trust", 100);
    await pages("gateway", "/gateways", 100);
    write("passkey", Rows.parse(await io.call("GET", "/passkeys")));
    const { name, people } = z
      .object({ name: z.string().nullable(), people: Rows })
      .parse(await io.call("GET", "/team"));
    if (name !== null) {
      write("team", [{ name }]);
      write("person", people);
    }
    closeSync(out);
  } catch (err) {
    closeSync(out);
    discard();
    throw err;
  } finally {
    process.off("exit", discard);
    for (const signal of SIGNALS) process.off(signal, stop);
  }
  io.print(`Written to ${safe(file)}. Only you can read it.`);
  for (const [type, count] of counts) io.print(`  ${type}: ${count}`);
  io.print(
    "It has addresses and previews of what your agents did. Delete it when you do not need it.",
  );
  return 0;
}
