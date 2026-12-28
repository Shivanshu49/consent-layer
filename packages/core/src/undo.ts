import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical-json.js";
import type { Manifest } from "./manifest.js";

/** The call that reverses another one, on the same server. */
export interface UndoCall {
  tool: string;
  params: Record<string, unknown>;
}

/** Names the `undo` that made a call. After you correct the manifest, that call does not count. */
export const undoHash = (undo: NonNullable<Manifest["undo"]>): string =>
  createHash("sha256").update(canonicalJson(undo)).digest("hex");

/** What an MCP tool answered, as far as we read it. */
interface Result {
  structuredContent?: unknown;
  content?: unknown;
}
const MAX_TEXT = 1_000_000;
const MAX_VALUE = 1000;

function readable({ structuredContent, content }: Result): unknown {
  if (structuredContent !== undefined) return structuredContent;
  const first: unknown = Array.isArray(content) ? content[0] : undefined;
  const text = (first as { text?: unknown } | undefined)?.text;
  if (typeof text !== "string" || text.length > MAX_TEXT) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function at(value: unknown, path: string): unknown {
  for (const key of path.split(".")) {
    if (typeof value !== "object" || value === null) return undefined;
    if (!Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/**
 * The reverse of a call that succeeded, or undefined if a value from its result is missing. Pass
 * only a manifest that the user confirmed, or a bundled one: whoever writes `undo` names the call.
 */
export function undoCall(
  manifest: Pick<Manifest, "undo">,
  params: Record<string, unknown>,
  result: Result,
): UndoCall | undefined {
  if (!manifest.undo) return undefined;
  const { tool, params: sources } = manifest.undo;
  const answer = Object.values(sources).some((from) => "result" in from)
    ? readable(result)
    : undefined;
  const made: [string, unknown][] = [];
  for (const [name, from] of Object.entries(sources)) {
    if ("value" in from) made.push([name, from.value]);
    else if ("param" in from) {
      if (Object.hasOwn(params, from.param))
        made.push([name, params[from.param]]);
    } else {
      const value = at(answer, from.result);
      const plain =
        (typeof value === "string" &&
          value !== "" &&
          value.length <= MAX_VALUE) ||
        // A larger number was rounded when the answer was parsed: it names another thing.
        (typeof value === "number" &&
          Math.abs(value) <= Number.MAX_SAFE_INTEGER) ||
        typeof value === "boolean";
      if (!plain) return undefined;
      made.push([name, value]);
    }
  }
  return { tool, params: Object.fromEntries(made) };
}
