import * as z from "zod/mini";
// Also sets Zod's jitless mode (the CSP blocks its eval probe) before any schema here parses.
import "./api";

/** GET /team. */
export const TeamSchema = z.object({
  /** Null: nobody started a team. */
  name: z.nullable(z.string()),
  people: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      role: z.string(),
      phone: z.boolean(),
      removed_at: z.nullable(z.string()),
    }),
  ),
});
export type Team = z.infer<typeof TeamSchema>;

const Count = z.int().check(z.gte(0));
/** GET /team/overview: the last 30 days. */
export const OverviewSchema = z.object({
  waiting: Count,
  total: Count,
  blocked: Count,
  failed: Count,
  untrusted: Count,
  asked: z.array(
    z.object({
      day: z.string().check(z.regex(/^\d{4}-\d{2}-\d{2}$/)),
      count: Count,
    }),
  ),
  people: z.array(z.object({ id: z.string(), approved: Count, denied: Count })),
  top: z.array(z.object({ action: z.string(), count: Count })),
});
export type Overview = z.infer<typeof OverviewSchema>;

/** The top of an axis for counts: 4, 10, 20, 40, 100, … so that its half is a whole number too. */
export function axisTop(max: number): number {
  for (let unit = 1; ; unit *= 10)
    for (const step of [4, 10, 20]) if (max <= step * unit) return step * unit;
}
