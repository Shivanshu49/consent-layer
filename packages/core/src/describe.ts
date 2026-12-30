/**
 * What the trusted displays print about an action: the terminal (`pnpm consent:approve`) and the
 * paired phone show these same lines. Every piece goes through forTerminal. Browser-safe: it
 * imports only the terminal sanitiser and the shared words.
 */
import { ASKED_BY_WORDS, RISK_WORDS, STATUS_WORDS } from "./action-words.js";
import { forTerminal } from "./terminal.js";

/** What a preview shows in place of a value it must not show. */
export const REDACTED = "[redacted]";
export const HOOK_APPROVED =
  "Approved. If Claude Code stopped waiting, retry the same call in that session.";
export const HOOK_WAITING = "waiting for Claude Code";

/** The fields of an action the trusted displays read. */
export interface ActionShown {
  id: string;
  hook?: boolean;
  agent: string;
  server: string;
  tool: string;
  action: string;
  risk: number;
  provenance: string;
  provenance_detail: string | null;
  decision: string;
  rule_id: string;
  reason: string;
  status: string;
  status_reason: string | null;
  /** One line of counts and flags that the API made from the params (core summarize). */
  summary?: string | null | undefined;
  params_preview: unknown;
  created_at: string | null;
  execute_at: string | null;
  expires_at: string | null;
  /** Only if more than one person must approve. */
  approvals?: ApprovalsShown | undefined;
}
/** Who approved an action so far. */
export interface ApprovalsShown {
  needed: number;
  /** Their names. */
  by: readonly string[];
  /** Whoever reads this did. */
  you: boolean;
}
/** What to tell somebody whose approval of an action, or of a change of the rules, is not the last. */
export const stillNeeded = (
  { needed, by }: ApprovalsShown,
  what: "action" | "rules" = "action",
): string => {
  const more = Math.max(1, needed - by.length);
  const people = more === 1 ? "person" : "people";
  return what === "action"
    ? `You approved it. It runs after ${more} more ${people} ${more === 1 ? "approves" : "approve"} it.`
    : `Nothing changed yet. It needs the same answer from ${more} more ${people}.`;
};
export const approvedSoFar = ({ needed, by }: ApprovalsShown): string =>
  `${by.length} of ${needed} approved${by.length ? `: ${by.map((name) => safe(name, 80)).join(", ")}` : ""}`;

const MAX_PARAM_LINES = 200;
/** Without `full`: longest value or line shown, in characters. */
const VALUE_CLIP = 400;

// U+2028 and U+2029 are built with fromCharCode: written raw (or as escapes SWC writes out raw)
// inside a regex literal, they end it.
const LINE_BREAK = new RegExp(
  `\\r\\n|[\\r\\n${String.fromCharCode(0x2028, 0x2029)}]`,
  "g",
);
/** Line breaks shown as ⏎ (forTerminal would drop them and run the words together), then made safe. */
export const safe = (text: string, max?: number) =>
  forTerminal(text.replace(LINE_BREAK, " ⏎ ").replace(/\t/g, " "), max);
export const words = <K>(map: ReadonlyMap<K, string>, key: K) =>
  map.get(key) ?? safe(String(key));
export const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString() : "unknown";
export const row = (label: string, value: string) =>
  `${label.padEnd(12)}${value}`;
/**
 * Every character outside printable ASCII as <U+XXXX>: look-alike letters stand out, and so do a
 * real line break (`<U+000A>`) and a `⏎` or `…` typed into the value to look like one.
 */
export const codePoints = (text: string) =>
  Array.from(text, (c) =>
    /[\x20-\x7e]/.test(c)
      ? c
      : `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`,
  ).join("");
/** Anything outside printable ASCII: such a key or value also gets a code-point line. */
const UNUSUAL = /[^\x20-\x7e]/;
/**
 * The code-point line for a key path with anything outside printable ASCII, cut as a value's is.
 * Keys inside a param are the agent's: an escape sequence in one hides text from `safe(path)`.
 */
const keyPoints = (indent: string, path: string, full = false): string[] =>
  UNUSUAL.test(path)
    ? [
        `${indent}key as code points: ${forTerminal(codePoints(full ? path : path.slice(0, VALUE_CLIP)), full ? Number.POSITIVE_INFINITY : 900)}`,
      ]
    : [];

/**
 * The most the trusted displays show of one action: values (leaves, and empty lists and objects),
 * nesting, and characters (keys and values). Past any of them the action is too large to review:
 * the view says how many values it left out, and it can only be denied (decide() asks about it,
 * the API refuses to approve it, and neither display offers Approve).
 */
export const REVIEW_LIMITS = {
  values: 10_000,
  depth: 32,
  chars: 1_000_000,
} as const;

/** What the phone and the terminal say in place of Approve for such an action. */
export const TOO_LARGE =
  "This action is too large to show in full. You can only deny it.";

const count = (n: number) => n.toLocaleString("en-US");

interface Flat {
  entries: [string, unknown][];
  /** Values counted but not shown: every one after the first cap was hit. */
  omitted: number;
  /** Which cap was hit first, in words. */
  over?: string;
}

/**
 * Every value with its path (`a.b[0]`), in order, until a REVIEW_LIMITS cap: from there on values
 * are only counted, never dropped silently. A loop, not recursion, so no nesting overflows it, and
 * a path is built only when it can still fit, so long keys cannot blow it up.
 */
function flatten(root: unknown): Flat {
  const entries: [string, unknown][] = [];
  let omitted = 0;
  let chars = 0;
  let over: string | undefined;
  // [value, its parent's path (null: not shown), what it adds to that path, depth]
  const stack: [unknown, string | null, string, number][] = [[root, "", "", 0]];
  while (stack.length > 0) {
    const [value, parent, step, depth] = stack.pop()!;
    let path: string | null = null;
    if (parent !== null && over === undefined) {
      if (depth > REVIEW_LIMITS.depth)
        over = `nested more than ${REVIEW_LIMITS.depth} levels deep`;
      else if (parent.length + step.length > REVIEW_LIMITS.chars - chars)
        over = `more than ${count(REVIEW_LIMITS.chars)} characters`;
      else path = parent + step;
    }
    if (value !== null && typeof value === "object") {
      const kids: [string, unknown][] = Array.isArray(value)
        ? value.map((item, i) => [`[${i}]`, item])
        : Object.entries(value).map(([key, item]) => [
            path ? `.${key}` : key,
            item,
          ]);
      for (let i = kids.length - 1; i >= 0; i--)
        stack.push([kids[i]![1], path, kids[i]![0], depth + 1]);
      // An empty list or object is a value of its own (the top level's is nothing to show).
      if (kids.length > 0 || depth === 0) continue;
    }
    if (path === null) {
      omitted++;
      continue;
    }
    const text =
      typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    if (entries.length >= REVIEW_LIMITS.values)
      over = `more than ${count(REVIEW_LIMITS.values)} values`;
    else if (chars + path.length + text.length > REVIEW_LIMITS.chars)
      over = `more than ${count(REVIEW_LIMITS.chars)} characters`;
    if (over !== undefined) {
      omitted++;
      continue;
    }
    chars += path.length + text.length;
    entries.push([path, value]);
  }
  return { entries, omitted, ...(over === undefined ? {} : { over }) };
}

/**
 * Why `params` is too large for the trusted displays to show in full (a REVIEW_LIMITS cap, in
 * words), or undefined. Such an action can only be denied.
 */
export function tooLargeToReview(params: unknown): string | undefined {
  return flatten(params).over;
}

/** Masking can shorten a value. Keep the original count for the trusted displays. */
export const omittedValues = (params: unknown) => flatten(params).omitted;

const notShown = (omitted: number) =>
  `  …(${count(omitted)} more ${omitted === 1 ? "value" : "values"} not shown)`;

/** describeParams' last line on the phone, which has a button instead of --full. */
export const PHONE_SHOW_ALL = "Tap Show everything to see it all.";

/** The redacted preview the API keeps for every action. */
export function describePreview(preview: unknown): string[] {
  const { entries, omitted } = flatten(preview);
  if (entries.length === 0 && omitted === 0)
    return ["Consent Layer can't show this action's details."];
  const lines = [
    "Parameters (only what the tool's manifest lets Consent Layer show):",
  ];
  let cut = 0;
  let cutKeys = 0;
  let hidden = 0;
  entries.forEach(([path, value], i) => {
    const text = typeof value === "string" ? value : String(value);
    const shown = safe(text, VALUE_CLIP);
    if (text === REDACTED) hidden++;
    if (shown.endsWith("…") || /^…\(\+\d+ more\)$/.test(text)) cut++;
    if (i >= MAX_PARAM_LINES) return;
    if (Array.from(path).length > VALUE_CLIP) cutKeys++;
    lines.push(`  ${safe(path, VALUE_CLIP)}: ${shown}`);
    lines.push(...keyPoints("    ", path));
    if (UNUSUAL.test(text))
      lines.push(
        `    as code points: ${forTerminal(codePoints(text.slice(0, 400)), 900)}`,
      );
  });
  if (entries.length > MAX_PARAM_LINES)
    lines.push(`  …(${entries.length - MAX_PARAM_LINES} more lines)`);
  if (omitted) lines.push(notShown(omitted));
  if (cut) lines.push(`${cut} value(s) were cut (…).`);
  if (cutKeys) lines.push(`${cutKeys} key(s) were cut (…).`);
  if (hidden) lines.push(`${hidden} field(s) are hidden ([redacted]).`);
  return lines;
}

/** Who asked, why, and what was decided: everything but the params. */
export function describeHeader(a: ActionShown): string[] {
  let status = words(STATUS_WORDS, a.status);
  if (a.hook && a.status === "executing") status = HOOK_WAITING;
  if (a.status === "pending_approval" && a.expires_at)
    status += `, expires ${when(a.expires_at)}`;
  if (a.status === "staged" && a.execute_at)
    status += `, ${a.hook ? "retry after" : "runs"} ${when(a.execute_at)}`;
  if (a.status_reason) status += ` (${safe(a.status_reason)})`;
  return [
    ...(a.summary ? [row("Summary", safe(a.summary, 300))] : []),
    row(
      "Action",
      `${safe(a.action)} (server "${safe(a.server)}", tool "${safe(a.tool)}")`,
    ),
    row("Agent", safe(a.agent)),
    row("Status", status),
    row("Risk", `${a.risk} · ${words(RISK_WORDS, a.risk)}`),
    row("Asked by", words(ASKED_BY_WORDS, a.provenance)),
    ...(a.provenance_detail ? [row("", safe(a.provenance_detail, 600))] : []),
    row("Why", safe(a.reason, 600)),
    row("Rule", safe(a.rule_id)),
    row("Decision", safe(a.decision)),
    ...(a.approvals ? [row("People", approvedSoFar(a.approvals))] : []),
  ];
}

/** The action as the API keeps it once it has ended: the redacted preview only. */
export function describeAction(a: ActionShown): string[] {
  return [...describeHeader(a), ...describePreview(a.params_preview)];
}

/** The warning above a write to a secrets file, whose content is shown in full below it. */
const secretsBanner = (file: string): string[] => [
  `!!! WARNING: this writes a secrets file: ${safe(file)}`,
  "!!! Its content is shown in full below (credentials masked). Check every line: an ssh config",
  "!!! can run commands, authorized_keys lets someone log in, .npmrc changes what npm runs.",
  "!!! Make sure no one else can see your screen.",
];

/**
 * Every param of a held action, decrypted: the trusted display shows what you approve. A value
 * with line breaks is shown line by line. Without `full`, values and lines are cut at VALUE_CLIP
 * characters and MAX_PARAM_LINES lines in all, and it says so; with it, nothing is cut. Every
 * piece goes through forTerminal, and anything outside printable ASCII, in a value or a key, is
 * spelled out as well.
 */
export function describeParams(
  params: unknown,
  secretsFiles: readonly string[],
  full = false,
  // How this display shows everything: the terminal's flag by default (the phone: PHONE_SHOW_ALL).
  showAll = "Run it again with --full to see everything.",
  originalOmitted = 0,
): string[] {
  const clip = full ? Number.POSITIVE_INFINITY : VALUE_CLIP;
  const lines = secretsFiles.flatMap(secretsBanner);
  const { entries, omitted: maskedOmitted } = flatten(params);
  // Masking preserves the leaf order. Stop at whichever cap came first.
  const omitted = Math.max(originalOmitted, maskedOmitted);
  entries.length = Math.max(0, entries.length + maskedOmitted - omitted);
  lines.push(
    omitted
      ? "Parameters (too many to show them all; decrypted for you; credentials masked):"
      : "Parameters (all of them, decrypted for you; credentials masked):",
  );
  if (entries.length === 0 && omitted === 0) lines.push("  (none)");
  let budget = full ? Number.POSITIVE_INFINITY : MAX_PARAM_LINES;
  let left = 0;
  let cut = 0;
  let cutKeys = 0;
  let masked = 0;
  // A key is cut where a value is, and counted apart.
  const keyText = (path: string) => {
    if (budget > 0 && Array.from(path).length > clip) cutKeys++;
    return `  ${safe(path, clip)}: `;
  };
  // `key`: the path printed in `prefix`, spelled out too when it needs it.
  const show = (
    prefix: string,
    text: string,
    pointsPrefix: string,
    key?: string,
  ) => {
    if (budget <= 0) {
      left++;
      return;
    }
    budget--;
    if (Array.from(text).length > clip) cut++;
    lines.push(`${prefix}${safe(text, clip)}`);
    if (key !== undefined) lines.push(...keyPoints(pointsPrefix, key, full));
    if (UNUSUAL.test(text))
      lines.push(
        `${pointsPrefix}as code points: ${forTerminal(codePoints(full ? text : text.slice(0, VALUE_CLIP)), full ? Number.POSITIVE_INFINITY : 900)}`,
      );
  };
  for (const [path, value] of entries) {
    const text =
      typeof value === "string"
        ? value
        : (JSON.stringify(value) ?? String(value));
    masked += text.match(/\[secret: /g)?.length ?? 0;
    const parts = text.split(LINE_BREAK);
    if (parts.length === 1) {
      show(keyText(path), text, "    ", path);
      continue;
    }
    if (parts.at(-1) === "") parts.pop();
    show(keyText(path), `(${parts.length} lines)`, "    ", path);
    for (const part of parts) show("    | ", part, "      ");
  }
  if (left) lines.push(`  …(${left} more lines)`);
  // Past a REVIEW_LIMITS cap even the full view leaves values out, and says so.
  if (omitted) lines.push(notShown(omitted));
  if (cut) lines.push(`${cut} value(s) or line(s) were cut (…).`);
  if (cutKeys) lines.push(`${cutKeys} key(s) were cut (…).`);
  if ((left || cut || cutKeys) && !omitted) lines.push(showAll);
  if (masked)
    lines.push(
      `${masked} credential(s) are masked ([secret: …]): only their kind and length are shown.`,
    );
  return lines;
}
