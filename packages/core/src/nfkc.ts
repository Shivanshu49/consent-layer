/** Combining marks, and the two letters that NFKC turns into one. No real text has 30 in a row. */
const MARKS = "[\\p{M}\\uFF9E\\uFF9F]{30}";
export const LONG_RUN = new RegExp(MARKS, "u");
const LONG_RUNS = new RegExp(MARKS, "gu");
/**
 * NFKC in linear time. Sorting one long run of combining marks takes quadratic time, so a run is
 * cut every 30 marks with U+034F, as Unicode's Stream-Safe Text Process does (UAX #15).
 */
export const nfkc = (text: string) =>
  text.replace(LONG_RUNS, "$&\u034F").normalize("NFKC");

/** Postgres refuses NUL, and half of a character that takes two (an emoji that was cut). */
export function storable<T>(value: T): T {
  if (typeof value === "string")
    return value.replaceAll("\0", "\uFFFD").toWellFormed() as T;
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(storable) as T;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [storable(k), storable(v)]),
  ) as T;
}
