import { z } from "zod";

const Id = z
  .string()
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, "use lowercase letters, digits, _ and -");

/** An action id or glob: `gmail.send`, `gmail.*`, `*.delete`, `*`. `*` matches any characters. */
const ActionGlob = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[a-z0-9_.*-]+$/,
    "use an action id or glob like gmail.* (lowercase, * as wildcard)",
  );

const ParamName = z.string().min(1).max(64);

export const STRING_OPS = [
  "equals",
  "not_equals",
  "contains",
  "not_contains",
  "starts_with",
  "not_starts_with",
  "ends_with",
  "not_ends_with",
] as const;
export const NUMBER_OPS = ["gt", "gte", "lt", "lte"] as const;

const Condition = z.union([
  z.strictObject({
    param: ParamName,
    op: z.enum(STRING_OPS),
    value: z.string().min(1).max(256),
  }),
  z.strictObject({
    param: ParamName,
    op: z.enum(NUMBER_OPS),
    value: z.number(),
  }),
]);

export const PolicySchema = z.strictObject({
  id: Id,
  /** deny: block (rule 2). delay: run after the undo window instead of asking (risk <= 2 only). */
  effect: z.enum(["deny", "delay"]),
  action: ActionGlob,
  /** All conditions must hold. Empty: every call to a matching action. */
  when: z.array(Condition).max(10).default([]),
  /** Shown to the user instead of the default reason. */
  reason: z.string().min(1).max(200).optional(),
});

const Window = z.enum(["minute", "hour", "day"]);

/** Blast-radius limits (rule 3). Exceeding one is a DENY. */
export const LimitSchema = z.union([
  // At most `max` matching actions per rolling window.
  z.strictObject({
    id: Id,
    action: ActionGlob,
    max: z.int().positive(),
    per: Window,
  }),
  // The `sum` param of matching actions may total at most `max` per rolling window.
  z.strictObject({
    id: Id,
    action: ActionGlob,
    max: z.number().positive(),
    per: Window,
    sum: ParamName,
  }),
  // At most `max` values across the `items` params of one action (e.g. to + cc + bcc).
  z.strictObject({
    id: Id,
    action: ActionGlob,
    max: z.int().positive(),
    items: z.array(ParamName).min(1).max(10),
  }),
]);

export type Policy = z.infer<typeof PolicySchema>;
export type Condition = z.infer<typeof Condition>;
export type Limit = z.infer<typeof LimitSchema>;
export const WINDOW_MS = {
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
} as const;

export function matchesAction(glob: string, action: string): boolean {
  let g = 0;
  let a = 0;
  let star = -1;
  let match = 0;
  while (a < action.length) {
    if (g < glob.length && glob[g] === "*") {
      star = g++;
      match = a;
    } else if (g < glob.length && glob[g] === action[a]) {
      g++;
      a++;
    } else if (star !== -1) {
      g = star + 1;
      a = ++match;
    } else {
      return false;
    }
  }
  while (g < glob.length && glob[g] === "*") g++;
  return g === glob.length;
}

const param = (params: Record<string, unknown>, name: string) =>
  Object.hasOwn(params, name) ? params[name] : undefined;

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
/** Combining marks, and the two letters that NFKC turns into one. No real text has 30 in a row. */
const MARKS = "[\\p{M}\\uFF9E\\uFF9F]{30}";
const LONG_RUN = new RegExp(MARKS, "u");
const LONG_RUNS = new RegExp(MARKS, "gu");
/**
 * NFKC in linear time. Sorting one long run of combining marks takes quadratic time, so a run is
 * cut every 30 marks with U+034F, as Unicode's Stream-Safe Text Process does (UAX #15).
 */
export const nfkc = (text: string) =>
  text.replace(LONG_RUNS, "$&\u034F").normalize("NFKC");
const clean = (text: string) => nfkc(text).replace(ZERO_WIDTH, "").trim();
const SEPARATOR = /[,;\n\r]/;

// An agent chooses these texts, and a policy reads them while the API holds its lock: each reader
// here takes linear time. No pattern with two repeats that can match the same characters.
/** An @ with something on both sides, in a text without spaces. */
const hasAddress = (text: string) => /.@./su.test(text);
/** `x@y` in `Name <x@y>` or `"Name" <x@y>`; undefined for anything else. */
function displayAddress(text: string): string | undefined {
  const open = text.lastIndexOf("<");
  if (open < 0 || !text.endsWith(">")) return undefined;
  const name = text.slice(0, open).trimEnd();
  const address = text.slice(open + 1, -1).trim();
  return (/^"[^"]*"$/.test(name) || !/[<>@"]/.test(name)) &&
    !/[<>\s]/.test(address) &&
    hasAddress(address)
    ? address
    : undefined;
}

/**
 * Splits a list string on `,`, `;` and line breaks, but not inside "quoted names" or <addresses>.
 * A quote or bracket left open (a trick to hide separators) falls back to splitting on every
 * separator. Several addresses run together without separators count as several values.
 */
export function splitList(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  let bracketed = false;
  for (const ch of text) {
    if (ch === '"' && !bracketed) quoted = !quoted;
    else if (ch === "<" && !quoted) bracketed = true;
    else if (ch === ">" && !quoted) bracketed = false;
    else if (SEPARATOR.test(ch) && !quoted && !bracketed) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  const pieces = quoted || bracketed ? text.split(SEPARATOR) : parts;
  return pieces
    .flatMap((piece) => {
      const trimmed = piece.trim();
      const addresses = trimmed.match(/@/g)?.length ?? 0;
      // More than one address that is not a single clean `Name <addr>`: take every address in it,
      // so "Bob <x@evil.com> me@company.com" is two recipients, not one string ending in
      // "@company.com".
      if (addresses < 2 || displayAddress(clean(trimmed)) !== undefined)
        return [trimmed];
      const found = trimmed.split(/[\s<>"',;]/).filter(hasAddress);
      return found.length > 0 ? found : [trimmed];
    })
    .filter(Boolean);
}

/**
 * Text as compared by conditions: NFKC, zero-width characters removed, trimmed, lowercased, and
 * `Name <x@y.com>`, `"x@y.com"` or `mailto:x@y.com` reduced to the bare address.
 */
export function normalizeText(text: string): string {
  const value = clean(text);
  const address = displayAddress(value) ?? value;
  return address
    .replace(/^(["'])(.*)\1$/s, "$2")
    .trim()
    .replace(/^mailto:/i, "")
    .toLowerCase();
}

/**
 * String leaves containing "@" in a recipient object or nested array, whatever the key:
 * `{ email }`, `{ address }`, `{ emailAddress }`, `{ value }`, Microsoft Graph's
 * `{ emailAddress: { name, address } }` and `{ value: [ ... ] }` lists all give their addresses.
 */
function addressLeaves(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return value.includes("@") ? [value] : [];
  if (depth >= 5 || value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap((item) => addressLeaves(item, depth + 1));
}

/** A cut run is not the text that was sent, so such a value counts as one that nobody can read. */
const UNREADABLE = {};
const textValues = (text: string): unknown[] =>
  splitList(text)
    .map((item) => (LONG_RUN.test(item) ? UNREADABLE : normalizeText(item)))
    .filter(Boolean);

/**
 * The values of a param for text matching and item counts: array items and list strings,
 * normalised. A recipient object (`{ email: "x@y.com", name: "X" }`) gives its addresses. Values
 * that cannot be read as text (an object without an address, a boolean, null) are kept as they
 * are, and conditions treat them as risky.
 */
export function valuesOf(value: unknown): unknown[] {
  const items: unknown[] = Array.isArray(value)
    ? (value as unknown[])
    : value === undefined || value === null
      ? []
      : [value];
  return items.flatMap((item): unknown[] => {
    if (typeof item === "string") return textValues(item);
    if (typeof item === "number") return [String(item)];
    const leaves = addressLeaves(item);
    return leaves.length > 0 ? leaves.flatMap(textValues) : [item];
  });
}

function stringMatches(
  op: (typeof STRING_OPS)[number],
  item: unknown,
  needle: string,
): boolean {
  if (typeof item !== "string") return false;
  const target = clean(needle).toLowerCase();
  const negated = op.startsWith("not_");
  const base = negated ? op.slice(4) : op;
  const hit =
    base === "equals"
      ? item === target
      : base === "contains"
        ? item.includes(target)
        : base === "starts_with"
          ? item.startsWith(target)
          : item.endsWith(target);
  return negated ? !hit : hit;
}

const CURRENCY =
  "[$€£¥₹₩₽¢]|usd|eur|gbp|jpy|inr|cny|cad|aud|chf|sek|nok|dkk|nzd|sgd|hkd|krw|brl|mxn|zar";
const AMOUNT = new RegExp(
  `^(?:${CURRENCY})?\\s*([+-]?[\\d.,]+)\\s*(?:${CURRENCY})?$`,
  "i",
);
const PLAIN_NUMBER = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

/**
 * A number from 1500, "1500", "1,500", "$1500", "1500 USD" or "USD 1,500.50". NaN for anything
 * else ("1.5k", "1.500,00", "lots"): callers must treat NaN as risky, never as small.
 */
export function parseAmount(value: unknown): number {
  if (typeof value === "number")
    return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value !== "string") return Number.NaN;
  const digits = AMOUNT.exec(clean(value))?.[1];
  return digits !== undefined && PLAIN_NUMBER.test(digits)
    ? Number(digits.replace(/,/g, ""))
    : Number.NaN;
}

const compare = (op: (typeof NUMBER_OPS)[number], n: number, bound: number) =>
  op === "gt"
    ? n > bound
    : op === "gte"
      ? n >= bound
      : op === "lt"
        ? n < bound
        : n <= bound;

/** "unknown": the answer depends on a value that could not be read. */
export type Match = "yes" | "no" | "unknown";

export interface ConditionResult {
  result: Match;
  /** For "unknown": e.g. "couldn't read amount, needs your review". */
  notes: string[];
}

export const needsReview = (param: string) =>
  `couldn't read ${param}, needs your review`;

/**
 * Whether a condition holds for a call's params. Deny rules use "any": one outside recipient is
 * enough. Delay rules use "every": every value must qualify. A value that cannot be read (an
 * amount like "1.5k", an object without an address) makes the answer "unknown" unless a readable
 * value already decides it. A missing param never satisfies a condition.
 */
export function checkCondition(
  condition: Condition,
  params: Record<string, unknown>,
  mode: "any" | "every",
): ConditionResult {
  const raw = param(params, condition.param);
  let tests: (boolean | undefined)[];
  if (typeof condition.value === "number") {
    const bound = condition.value;
    const op = condition.op as (typeof NUMBER_OPS)[number];
    // Not split on commas: "1,500" is one amount.
    const values: unknown[] = Array.isArray(raw)
      ? (raw as unknown[])
      : raw === undefined || raw === null
        ? []
        : [raw];
    tests = values.map((item) => {
      const n = parseAmount(item);
      return Number.isNaN(n) ? undefined : compare(op, n, bound);
    });
  } else {
    const op = condition.op as (typeof STRING_OPS)[number];
    const needle = condition.value;
    tests = valuesOf(raw).map((item) =>
      typeof item === "string" ? stringMatches(op, item, needle) : undefined,
    );
  }

  if (tests.length === 0) return { result: "no", notes: [] };
  const decided = mode === "any" ? tests.includes(true) : tests.includes(false);
  if (decided) return { result: mode === "any" ? "yes" : "no", notes: [] };
  return tests.includes(undefined)
    ? { result: "unknown", notes: [needsReview(condition.param)] }
    : { result: mode === "any" ? "no" : "yes", notes: [] };
}

/** All conditions must hold: any "no" -> no; all "yes" -> yes; otherwise unknown. */
export function evaluatePolicy(
  policy: Policy,
  action: string,
  params: Record<string, unknown>,
): ConditionResult {
  if (!matchesAction(policy.action, action)) return { result: "no", notes: [] };
  const mode = policy.effect === "deny" ? "any" : "every";
  const results = policy.when.map((condition) =>
    checkCondition(condition, params, mode),
  );
  if (results.some((r) => r.result === "no"))
    return { result: "no", notes: [] };
  const notes = results.flatMap((r) => r.notes);
  return { result: notes.length > 0 ? "unknown" : "yes", notes };
}
