import * as z from "zod/mini";

const count = z.int().check(z.gte(0));
/** GET /digest: the last 24 hours in numbers. */
export const DigestSchema = z.object({
  since: z.string(),
  until: z.string(),
  total: count,
  waiting: count,
  ran: count,
  failed: count,
  denied: count,
  blocked: count,
  untrusted: count,
  top: z.array(z.object({ action: z.string(), count })),
});
export type Digest = z.infer<typeof DigestSchema>;
