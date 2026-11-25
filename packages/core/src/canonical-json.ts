/**
 * JSON with object keys sorted (by UTF-16 code units, as RFC 8785), so equal values always give
 * the same string. Used for de-duplicating calls and, later, for hashing audit events.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : item,
  );
}
