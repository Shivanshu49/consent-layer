import * as z from "zod/mini";
import { api } from "./api";

/**
 * This device remembers the newest event of the audit log that it saw. The log is a hash chain, so
 * that one hash stands for everything before it. If the log is cut or written again later, the
 * hash is gone, also if somebody changed the checkpoint file beside the database too.
 */
const KEY = "consent-layer:audit-head";
const HeadSchema = z.object({
  head: z.nullable(z.object({ seq: z.number(), hash: z.string() })),
  seen: z.nullable(z.string()),
});
type Kept = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** False if the event that this device saw last is not in the log any more. */
export async function auditHeadKept(
  storage: Kept = localStorage,
): Promise<boolean> {
  const [, seq, hash] =
    /^(\d{1,15})\.([0-9a-f]{64})$/.exec(storage.getItem(KEY) ?? "") ?? [];
  const { head, seen } = await api(
    "GET",
    `/audit/head${seq ? `?seen=${seq}` : ""}`,
    HeadSchema,
  );
  // Then the old one stays, so that the warning does not go away by itself.
  if (hash && seen !== hash) return false;
  if (head) storage.setItem(KEY, `${head.seq}.${head.hash}`);
  return true;
}

/** You know why the log changed: a restored backup, or deleted data. */
export async function acceptAuditLog(
  storage: Kept = localStorage,
): Promise<void> {
  storage.removeItem(KEY);
  await auditHeadKept(storage);
}
