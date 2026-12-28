/**
 * Does a call fit the tool's own input schema? A call that the server would refuse anyway must not
 * ask the user first. It finds missing params and wrong types only, and nothing here makes a call
 * run: the server still checks everything.
 *
 * The server writes the schema, so this follows the params and never the schema: no pattern, no
 * `$ref` and no `anyOf`, which can each take a very long time.
 */
const MAX_NODES = 20_000;
const MAX_DEPTH = 32;
/** Names and types of the schema that it reads. They count again for each row of a list. */
const MAX_NAMES = 200_000;
/** Some servers write others (`any`, `float`): those say nothing here. */
const TYPES = new Set<unknown>(["string", "number", "integer", "boolean", "object", "array", "null"]); // prettier-ignore

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const typeOf = (value: unknown) =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

function fits(value: unknown, type: unknown): boolean {
  if (type === "integer")
    return typeof value === "number" && Number.isInteger(value);
  return typeOf(value) === type;
}

/** What is wrong with the first param that does not fit, in words for the agent. */
export function paramsProblem(
  schema: unknown,
  params: Record<string, unknown>,
): string | undefined {
  const todo = [{ schema, value: params as unknown, path: "", depth: 0 }];
  let left = MAX_NAMES;
  for (let n = 0; n < todo.length && n < MAX_NODES; n += 1) {
    const { schema, value, path, depth } = todo[n]!;
    if (!isObject(schema) || "$ref" in schema || depth > MAX_DEPTH) continue;
    const { type, required, properties, items, nullable } = schema;
    const types = Array.isArray(type) ? (type as unknown[]) : [type];
    if (Array.isArray(required)) left -= required.length;
    left -= types.length;
    if (left < 0) return undefined;
    if (value === null && nullable === true) continue;
    // Many Python servers read numbers, lists and objects from a text.
    if (
      types.length > 0 &&
      typeof value !== "string" &&
      types.every((t) => TYPES.has(t) && !fits(value, t))
    )
      return `${path || "the parameters"} must be ${types.slice(0, 5).join(" or ")}, not ${typeOf(value)}`;
    const below = (key: string) =>
      (path ? `${path}.${key}` : key).slice(0, 200);
    if (isObject(value)) {
      const missing = Array.isArray(required)
        ? (required as unknown[]).find(
            (key) => typeof key === "string" && !Object.hasOwn(value, key),
          )
        : undefined;
      if (typeof missing === "string") return `${below(missing)} is missing`;
      if (isObject(properties))
        for (const key of Object.keys(value))
          if (Object.hasOwn(properties, key))
            todo.push({
              schema: properties[key],
              value: value[key],
              path: below(key),
              depth: depth + 1,
            });
    } else if (Array.isArray(value) && isObject(items)) {
      for (const [i, item] of value.slice(0, MAX_NODES).entries())
        todo.push({
          schema: items,
          value: item,
          path: below(String(i)),
          depth: depth + 1,
        });
    }
  }
  return undefined;
}
