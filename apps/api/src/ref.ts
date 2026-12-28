import { createHash } from "node:crypto";

/** A short, stable reference for the audit log (a passkey, a session): never the id itself. */
export const ref = (id: string) =>
  createHash("sha256").update(id).digest("hex").slice(0, 16);
