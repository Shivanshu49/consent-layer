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

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function matchesAction(glob: string, action: string): boolean {
  return new RegExp(`^${glob.split("*").map(escapeRegExp).join(".*")}$`).test(
    action,
  );
}

const param = (params: Record<string, unknown>, name: string) =>
  Object.hasOwn(params, name) ? params[name] : undefined;

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const clean = (text: string) =>
  text.normalize("NFKC").replace(ZERO_WIDTH, "").trim();
const SEPARATOR = /[,;\n\r]/;
const DISPLAY_ADDRESS = /^(?:"[^"]*"|[^<>"]*)\s*<\s*([^<>\s]+@[^<>\s]+)\s*>$/;
const ADDRESS_LIKE = /[^\s<>"',;]+@[^\s<>"',;]+/g;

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
      return addresses > 1 && !DISPLAY_ADDRESS.test(clean(trimmed))
        ? (trimmed.match(ADDRESS_LIKE) ?? [trimmed])
        : [trimmed];
    })
    .filter(Boolean);
}

/**
 * Text as compared by conditions: NFKC, zero-width characters removed, trimmed, lowercased, and
 * `Name <x@y.com>`, `"x@y.com"` or `mailto:x@y.com` reduced to the bare address.
 */
export function normalizeText(text: string): string {
  const value = clean(text);
  const address = DISPLAY_ADDRESS.exec(value)?.[1] ?? value;
  return address
    .replace(/^(["'])(.*)\1$/s, "$2")
    .trim()
    .replace(/^mailto:/i, "")
    .toLowerCase();
}

/** The values of a param for text matching and item counts: array items and list strings, normalised. */
export function valuesOf(value: unknown): unknown[] {
  const items: unknown[] = Array.isArray(value)
    ? (value as unknown[])
    : value === undefined || value === null
      ? []
      : [value];
  return items.flatMap((item) =>
    typeof item === "string"
      ? splitList(item).map(normalizeText).filter(Boolean)
      : typeof item === "number"
        ? [String(item)]
        : [item],
  );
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

export interface ConditionResult {
  holds: boolean;
  /** Values that could not be read, e.g. "couldn't read amount '1.5k', treated as risky". */
  notes: string[];
}

/**
 * Whether a condition holds for a call's params. Deny rules use "any": one external recipient, or
 * one amount that cannot be read, is enough to block. Delay rules use "every": every value must
 * qualify, and an unreadable amount never does. A missing param never satisfies a condition.
 */
export function checkCondition(
  condition: Condition,
  params: Record<string, unknown>,
  mode: "any" | "every",
): ConditionResult {
  const raw = param(params, condition.param);
  if (typeof condition.value === "number") {
    const bound = condition.value;
    const op = condition.op as (typeof NUMBER_OPS)[number];
    // Not split on commas: "1,500" is one amount.
    const values: unknown[] = Array.isArray(raw)
      ? (raw as unknown[])
      : raw === undefined || raw === null
        ? []
        : [raw];
    const notes: string[] = [];
    const results = values.map((item) => {
      const n = parseAmount(item);
      if (!Number.isNaN(n)) return compare(op, n, bound);
      notes.push(
        `couldn't read ${condition.param} '${String(item).slice(0, 40)}', treated as risky`,
      );
      return mode === "any";
    });
    const holds =
      results.length > 0 &&
      (mode === "any" ? results.some(Boolean) : results.every(Boolean));
    return { holds, notes };
  }
  const op = condition.op as (typeof STRING_OPS)[number];
  const needle = condition.value;
  const values = valuesOf(raw);
  const test = (item: unknown) => stringMatches(op, item, needle);
  const holds =
    values.length > 0 &&
    (mode === "any" ? values.some(test) : values.every(test));
  return { holds, notes: [] };
}

export function evaluatePolicy(
  policy: Policy,
  action: string,
  params: Record<string, unknown>,
): { matches: boolean; notes: string[] } {
  if (!matchesAction(policy.action, action))
    return { matches: false, notes: [] };
  const mode = policy.effect === "deny" ? "any" : "every";
  const notes: string[] = [];
  let matches = true;
  for (const condition of policy.when) {
    const result = checkCondition(condition, params, mode);
    notes.push(...result.notes);
    matches &&= result.holds;
  }
  return { matches, notes };
}
