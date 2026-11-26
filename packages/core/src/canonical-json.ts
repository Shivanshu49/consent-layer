/**
 * RFC 8785 JSON Canonicalization Scheme (JCS): object keys sorted by UTF-16 code units, numbers
 * as ECMAScript prints them, strings escaped as JSON.stringify does, no whitespace. Equal values
 * always give the same string, so it is safe to hash (audit chain, revision hashes, dedupe).
 * Strict: a value that is not I-JSON (NaN, Infinity, a lone surrogate, a BigInt, a function)
 * throws instead of being silently changed. Object properties that are `undefined` are skipped,
 * as JSON.stringify does.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, "$");
}

const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function serialize(value: unknown, path: string): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value))
        throw new TypeError(`JCS: ${path} is not a finite number`);
      // ECMAScript Number-to-String, as RFC 8785 requires (-0 prints as 0).
      return JSON.stringify(value);
    case "string":
      if (LONE_SURROGATE.test(value))
        throw new TypeError(`JCS: ${path} has a lone surrogate`);
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value))
        return `[${value.map((item, i) => serialize(item, `${path}[${i}]`)).join(",")}]`;
      const withJson = value as { toJSON?: () => unknown };
      if (typeof withJson.toJSON === "function")
        return serialize(withJson.toJSON(), path);
      const entries = Object.entries(value)
        .filter(([, item]) => item !== undefined)
        // UTF-16 code unit order: JavaScript's default string comparison.
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (const [key] of entries)
        if (LONE_SURROGATE.test(key))
          throw new TypeError(`JCS: a key in ${path} has a lone surrogate`);
      return `{${entries
        .map(
          ([key, item]) =>
            `${JSON.stringify(key)}:${serialize(item, `${path}.${key}`)}`,
        )
        .join(",")}}`;
    }
    default:
      throw new TypeError(`JCS: ${path} is a ${typeof value}, not JSON`);
  }
}
