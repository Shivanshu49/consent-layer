/**
 * The trusted display, in the terminal: `pnpm consent:approve | deny | cancel | kill-switch |
 * revisions | gateways`. Shows exactly what you are deciding (every field through forTerminal), then asks you
 * to type the operation's word. Anything else, or no terminal, sends nothing. It signs with the
 * approver key, so run it from your own shell, never one an agent controls.
 */
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import {
  ASKED_BY_WORDS,
  EMPTY_POLICY_SET,
  EffectivePoliciesSchema,
  KillSwitchResponseSchema,
  type Limit,
  type Policy,
  type PolicySet,
  type PolicySetDiff,
  REDACTED,
  RISK_WORDS,
  type RevisionView,
  STATUS_WORDS,
  RevisionViewSchema,
  Ulid,
  approverSecretFile,
  diffPolicySets,
  forTerminal,
  policySetHash,
  readKeyFile,
} from "@consent-layer/core";
import { z } from "zod";
import { ApiError, approverClient } from "./approver-client.js";
import { ABORTED_EXIT, PromptAborted, askLine, stopOnCtrlC } from "./prompt.js";

export type Call = ReturnType<typeof approverClient>;
export interface Io {
  call: Call;
  ask(question: string): Promise<string>;
  print(line: string): void;
  /** stdin is a terminal. Without one nothing is ever confirmed. */
  interactive: boolean;
}
type Exit = 0 | 1 | 2 | typeof ABORTED_EXIT;
/** approve and deny answer a waiting action; cancel undoes a scheduled one before it runs. */
type Op = "approve" | "deny" | "cancel";
/** The status each operation acts on. */
const ACTS_ON: Record<Op, "pending_approval" | "staged"> = {
  approve: "pending_approval",
  deny: "pending_approval",
  cancel: "staged",
};

const ActionShownSchema = z
  .object({
    id: z.string(),
    agent: z.string(),
    server: z.string(),
    tool: z.string(),
    action: z.string(),
    risk: z.int().min(0).max(3),
    provenance: z.string(),
    provenance_detail: z.string().nullable(),
    decision: z.string(),
    rule_id: z.string(),
    reason: z.string(),
    status: z.string(),
    status_reason: z.string().nullable(),
    params_preview: z.unknown(),
    created_at: z.string().nullable(),
    execute_at: z.string().nullable(),
    expires_at: z.string().nullable(),
  })
  .loose();
type ActionShown = z.infer<typeof ActionShownSchema>;

/** A revision as the API sends it. Its `diff` is not used: the CLI works the changes out itself. */
const RevisionFetchedSchema = RevisionViewSchema.extend({
  diff: z.unknown().optional(),
});
const matchesHash = (r: RevisionView) =>
  policySetHash({ policies: r.policies, limits: r.limits }) === r.content_hash;

/** A held action's params, decrypted by the API, known credential formats masked. */
const ParamsSchema = z.object({
  held: z.boolean(),
  params: z.unknown().optional(),
  secrets_files: z.array(z.string()).optional(),
});

const GatewayShownSchema = z.object({
  id: z.string(),
  confirmed: z.boolean(),
  confirmed_at: z.string().nullable(),
  first_seen_at: z.string(),
  last_seen_at: z.string(),
});
type GatewayShown = z.infer<typeof GatewayShownSchema>;

const MAX_PARAM_LINES = 200;
/** Without --full: longest value or line shown, in characters. */
const VALUE_CLIP = 400;
/** Longest line or question printed, after each field's own cap. */
const LINE_MAX = 2_000;
const NO_TERMINAL =
  "No terminal: nothing was sent. Run this in your own terminal.";

// U+2028 and U+2029 are built with fromCharCode: written raw (or as escapes SWC writes out raw)
// inside a regex literal, they end it.
const LINE_BREAK = new RegExp(
  `\\r\\n|[\\r\\n${String.fromCharCode(0x2028, 0x2029)}]`,
  "g",
);
/** Line breaks shown as ⏎ (forTerminal would drop them and run the words together), then made safe. */
const safe = (text: string, max?: number) =>
  forTerminal(text.replace(LINE_BREAK, " ⏎ ").replace(/\t/g, " "), max);
const words = <K>(map: ReadonlyMap<K, string>, key: K) =>
  map.get(key) ?? safe(String(key));
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString() : "unknown";
const row = (label: string, value: string) => `${label.padEnd(12)}${value}`;
/**
 * Every character outside printable ASCII as <U+XXXX>: look-alike letters stand out, and so do a
 * real line break (`<U+000A>`) and a `⏎` or `…` typed into the value to look like one.
 */
const codePoints = (text: string) =>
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

export const confirms = (word: string, answer: string) =>
  answer.trim().toLowerCase() === word;

/** Asks for the word. Without a terminal, or with any other answer, says so and returns false. */
async function typed(
  io: Io,
  word: string,
  question: string,
  declined: string,
): Promise<boolean> {
  if (!io.interactive) {
    io.print(NO_TERMINAL);
    return false;
  }
  if (confirms(word, await io.ask(question))) return true;
  io.print(declined);
  return false;
}

function flatten(value: unknown, path: string, out: [string, unknown][]) {
  if (out.length > 10_000) return;
  if (Array.isArray(value)) {
    if (value.length === 0 && path) out.push([path, value]);
    value.forEach((item, i) => flatten(item, `${path}[${i}]`, out));
  } else if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0 && path) out.push([path, value]);
    for (const [key, item] of entries)
      flatten(item, path ? `${path}.${key}` : key, out);
  } else out.push([path, value]);
}

function describePreview(preview: unknown): string[] {
  const entries: [string, unknown][] = [];
  flatten(preview, "", entries);
  if (entries.length === 0)
    return ["Consent Layer can't show this action's details."];
  const lines = [
    "Parameters (only what the tool's manifest lets Consent Layer show):",
  ];
  let cut = 0;
  let hidden = 0;
  entries.forEach(([path, value], i) => {
    const text = typeof value === "string" ? value : String(value);
    const shown = safe(text, 400);
    if (text === REDACTED) hidden++;
    if (shown.endsWith("…") || /^…\(\+\d+ more\)$/.test(text)) cut++;
    if (i >= MAX_PARAM_LINES) return;
    lines.push(`  ${safe(path)}: ${shown}`);
    lines.push(...keyPoints("    ", path));
    if (UNUSUAL.test(text))
      lines.push(
        `    as code points: ${forTerminal(codePoints(text.slice(0, 400)), 900)}`,
      );
  });
  if (entries.length > MAX_PARAM_LINES)
    lines.push(`  …(${entries.length - MAX_PARAM_LINES} more lines)`);
  if (cut) lines.push(`${cut} value(s) were cut (…).`);
  if (hidden) lines.push(`${hidden} field(s) are hidden ([redacted]).`);
  return lines;
}

/** Who asked, why, and what was decided: everything but the params. */
function describeHeader(a: ActionShown): string[] {
  let status = words(STATUS_WORDS, a.status);
  if (a.status === "pending_approval" && a.expires_at)
    status += `, expires ${when(a.expires_at)}`;
  if (a.status === "staged" && a.execute_at)
    status += `, runs ${when(a.execute_at)}`;
  if (a.status_reason) status += ` (${safe(a.status_reason)})`;
  return [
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
): string[] {
  const clip = full ? Number.POSITIVE_INFINITY : VALUE_CLIP;
  const lines = secretsFiles.flatMap(secretsBanner);
  lines.push(
    "Parameters (all of them, decrypted for you; credentials masked):",
  );
  const entries: [string, unknown][] = [];
  flatten(params, "", entries);
  if (entries.length === 0) lines.push("  (none)");
  let budget = full ? Number.POSITIVE_INFINITY : MAX_PARAM_LINES;
  let left = 0;
  let cut = 0;
  let masked = 0;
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
      show(`  ${safe(path)}: `, text, "    ", path);
      continue;
    }
    if (parts.at(-1) === "") parts.pop();
    show(`  ${safe(path)}: `, `(${parts.length} lines)`, "    ", path);
    for (const part of parts) show("    | ", part, "      ");
  }
  if (left) lines.push(`  …(${left} more lines)`);
  if (cut) lines.push(`${cut} value(s) or line(s) were cut (…).`);
  if (left || cut) lines.push("Run it again with --full to see everything.");
  if (masked)
    lines.push(
      `${masked} credential(s) are masked ([secret: …]): only their kind and length are shown.`,
    );
  return lines;
}

const applies = (a: "now" | "on_confirm") =>
  a === "now" ? "applies now" : "applies on confirm";

function describePolicy(sign: string, p: Policy, when?: string): string[] {
  return [
    `  ${sign} ${safe(p.effect)} policy "${safe(p.id, 64)}" on ${safe(p.action)}${when ? `  (${when})` : ""}`,
    ...p.when.map(
      (c) =>
        `      when ${safe(c.param, 64)} ${safe(c.op, 64)} ${typeof c.value === "number" ? c.value : `"${safe(c.value, 400)}"`}`,
    ),
    ...(p.reason ? [`      reason: ${safe(p.reason)}`] : []),
  ];
}

function describeLimit(sign: string, l: Limit, when?: string): string {
  const what =
    "items" in l
      ? `at most ${l.max} values across ${safe(l.items.join(", "), 700)}`
      : "sum" in l
        ? `"${safe(l.sum, 64)}" totals at most ${l.max} per ${safe(l.per, 64)}`
        : `at most ${l.max} per ${safe(l.per, 64)}`;
  return `  ${sign} limit "${safe(l.id, 64)}" on ${safe(l.action)}: ${what}${when ? `  (${when})` : ""}`;
}

/**
 * A revision: its own rules, every one (checked against its hash by the caller), then what
 * confirming it changes against the confirmed revision `against` (both worked out here from
 * hash-checked content, never the API's word for it).
 */
export function describeRevision(
  r: RevisionView,
  diff: PolicySetDiff,
  against: string | null,
): string[] {
  const rules = [
    ...r.policies.flatMap((p) => describePolicy("·", p)),
    ...r.limits.map((l) => describeLimit("·", l)),
  ];
  const items = [
    ...diff.added_policies.flatMap((c) =>
      describePolicy("+", c.item, applies(c.applies)),
    ),
    ...diff.removed_policies.flatMap((c) =>
      describePolicy("-", c.item, applies(c.applies)),
    ),
    ...diff.added_limits.map((c) =>
      describeLimit("+", c.item, applies(c.applies)),
    ),
    ...diff.removed_limits.map((c) =>
      describeLimit("-", c.item, applies(c.applies)),
    ),
  ];
  return [
    row("Revision", safe(r.id)),
    row("Status", safe(r.status)),
    row("From", `gateway ${safe(r.proposed_by, 64)}`),
    row("Created", when(r.created_at)),
    row("Hash", safe(r.content_hash)),
    `Its rules (${r.policies.length} policies, ${r.limits.length} limits; they match its hash):`,
    ...(rules.length ? rules : ["  None."]),
    `Changes against ${against ? `the confirmed revision ${safe(against, 64)}` : "nothing confirmed yet"}, worked out here (applies now: already in force while pending; applies on confirm: waits for you):`,
    ...(items.length ? items : ["  None."]),
  ];
}

export const describeGateway = (g: GatewayShown): string[] => [
  `${safe(g.id, 64)}  ${g.confirmed ? "confirmed" : "not confirmed"}  first seen ${when(g.first_seen_at)}  last seen ${when(g.last_seen_at)}`,
];

// --- commands -----------------------------------------------------------------------------------

const PAGE = 200;

async function listHeld(io: Io, op: Op, after?: string): Promise<Exit> {
  const actions = z
    .array(ActionShownSchema)
    .parse(
      await io.call(
        "GET",
        `/actions?status=${ACTS_ON[op]}&limit=${PAGE}${after ? `&after=${after}` : ""}`,
      ),
    );
  if (actions.length === 0) {
    io.print(
      op === "cancel"
        ? "Nothing is scheduled."
        : "Nothing is waiting for approval.",
    );
    return 0;
  }
  for (const a of actions)
    io.print(
      `${safe(a.id, 64)}  ${safe(a.action)}  risk ${a.risk}  ${words(ASKED_BY_WORDS, a.provenance)}  ${op === "cancel" ? `runs ${when(a.execute_at)}` : `expires ${when(a.expires_at)}`}`,
    );
  io.print(`Review one with: pnpm consent:${op} <id>`);
  const last = actions.at(-1);
  if (actions.length === PAGE && last && isId(last.id))
    io.print(
      `Showing ${PAGE}; there may be more: pnpm consent:${op} --after ${last.id}`,
    );
  return 0;
}

async function decideAction(
  io: Io,
  op: Op,
  id: string,
  full: boolean,
): Promise<Exit> {
  const a = ActionShownSchema.parse(await io.call("GET", `/actions/${id}`));
  if (a.status !== ACTS_ON[op]) {
    for (const line of describeAction(a)) io.print(line);
    io.print(`Nothing to ${op}: it is ${words(STATUS_WORDS, a.status)}.`);
    if (op === "cancel" && a.status === "pending_approval")
      io.print(`To stop it, deny it: pnpm consent:deny ${id}`);
    return 1;
  }
  for (const line of describeHeader(a)) io.print(line);
  const held = ParamsSchema.parse(
    await io.call("GET", `/actions/${id}/params`),
  );
  const shown = held.held
    ? describeParams(held.params, held.secrets_files ?? [], full)
    : [
        "Its params are gone (it has just ended); the redacted preview:",
        ...describePreview(a.params_preview),
      ];
  for (const line of shown) io.print(line);
  const ok = await typed(
    io,
    op,
    op === "cancel"
      ? `Type "cancel" to cancel it; anything else leaves it scheduled: `
      : `Type "${op}" to ${op} it; anything else leaves it waiting: `,
    {
      approve: "Not approved. Nothing was sent.",
      deny: "Not denied. Nothing was sent.",
      cancel: `Not cancelled. Nothing was sent: it still runs ${when(a.execute_at)}.`,
    }[op],
  );
  if (!ok) return 1;
  await io.call("POST", `/actions/${id}/${op}`);
  io.print(
    {
      approve: "Approved: it runs now.",
      deny: "Denied: it will not run.",
      cancel: "Cancelled: it will not run.",
    }[op],
  );
  return 0;
}

async function killSwitch(
  io: Io,
  want: "status" | "on" | "off",
): Promise<Exit> {
  if (want === "on") {
    const r = KillSwitchResponseSchema.parse(
      await io.call("POST", "/kill-switch", { on: true }),
    );
    io.print(
      `Kill switch on: ${r.cancelled} held action(s) cancelled, ${r.failed} due action(s) stopped.`,
    );
    return 0;
  }
  const { kill_switch: on } = z
    .object({ kill_switch: z.boolean() })
    .parse(await io.call("GET", "/kill-switch"));
  if (want === "status" || !on) {
    io.print(
      want === "status"
        ? `Kill switch: ${on ? "on" : "off"}`
        : "The kill switch is already off.",
    );
    return 0;
  }
  const ok = await typed(
    io,
    "off",
    'Type "off" to turn the kill switch off (nothing it cancelled comes back): ',
    "Still on. Nothing was sent.",
  );
  if (!ok) return 1;
  await io.call("POST", "/kill-switch", { on: false });
  io.print("Kill switch off: agents can act again.");
  return 0;
}

async function revisions(
  io: Io,
  id?: string,
  op?: "confirm" | "reject",
): Promise<Exit> {
  if (!id) {
    const rows = z
      .array(RevisionViewSchema)
      .parse(await io.call("GET", "/policies/revisions"));
    if (rows.length === 0) io.print("No policy revisions.");
    for (const r of rows)
      io.print(
        `${safe(r.id)}  ${safe(r.status)}  from gateway ${safe(r.proposed_by, 64)}  ${when(r.created_at)}`,
      );
    return 0;
  }
  const r = RevisionFetchedSchema.parse(
    await io.call("GET", `/policies/revisions/${id}`),
  );
  // The hash you confirm must be the content you are shown: check it before showing anything.
  if (!matchesHash(r)) {
    io.print(
      "This revision's content does not match its hash: nothing shown, nothing sent.",
    );
    return 1;
  }
  // What confirming it changes, worked out here against the confirmed revision's own
  // hash-checked content: the API's diff is not taken on trust.
  const { confirmed_revision: against } = EffectivePoliciesSchema.parse(
    await io.call("GET", "/policies/effective"),
  );
  let active: PolicySet = EMPTY_POLICY_SET;
  if (against === r.id) active = r;
  else if (against) {
    const c = RevisionFetchedSchema.parse(
      await io.call("GET", `/policies/revisions/${against}`),
    );
    if (c.id !== against || !matchesHash(c)) {
      io.print(
        "The confirmed revision's content does not match its hash: nothing shown, nothing sent.",
      );
      return 1;
    }
    active = c;
  }
  const diff = diffPolicySets(
    { policies: active.policies, limits: active.limits },
    { policies: r.policies, limits: r.limits },
  );
  for (const line of describeRevision(r, diff, against)) io.print(line);
  if (!op) return 0;
  if (r.status !== "pending") {
    io.print(`Nothing to ${op}: it is ${safe(r.status)}.`);
    return 1;
  }
  const ok =
    op === "confirm"
      ? await typed(
          io,
          "confirm",
          'Type "confirm" to confirm exactly this revision; anything else changes nothing: ',
          "Not confirmed. Nothing was sent.",
        )
      : await typed(
          io,
          "reject",
          'Type "reject" to dismiss it (its denies and limits stop applying): ',
          "Not rejected. Nothing was sent.",
        );
  if (!ok) return 1;
  if (op === "confirm") {
    await io.call("POST", `/policies/revisions/${id}/confirm`, {
      content_hash: r.content_hash,
    });
    io.print("Confirmed: these rules are in force now.");
  } else {
    await io.call("POST", `/policies/revisions/${id}/reject`);
    io.print("Rejected: its rules no longer apply.");
  }
  return 0;
}

async function gateways(
  io: Io,
  id?: string,
  op?: "confirm" | "revoke",
): Promise<Exit> {
  const all = z
    .array(GatewayShownSchema)
    .parse(await io.call("GET", "/gateways"));
  if (!id || !op) {
    if (all.length === 0) io.print("No gateways yet.");
    for (const g of all) for (const line of describeGateway(g)) io.print(line);
    return 0;
  }
  const g = all.find((x) => x.id === id);
  if (!g) {
    io.print(`No gateway ${id}.`);
    return 1;
  }
  for (const line of describeGateway(g)) io.print(line);
  if (op === "confirm") {
    const ok = await typed(
      io,
      "confirm",
      `Type "confirm" to let gateway ${id} share your limits: `,
      "Not confirmed. Nothing was sent.",
    );
    if (!ok) return 1;
    await io.call("POST", `/gateways/${id}/confirm`);
    io.print(`Confirmed: gateway ${id} shares your limits.`);
    return 0;
  }
  const ok = await typed(
    io,
    "revoke",
    `Type "revoke" to revoke gateway ${id} (its held actions are cancelled): `,
    "Not revoked. Nothing was sent.",
  );
  if (!ok) return 1;
  const r = z
    .object({ cancelled: z.int(), failed: z.int() })
    .loose()
    .parse(await io.call("POST", `/gateways/${id}/revoke`));
  io.print(
    `Revoked: ${r.cancelled} held action(s) cancelled, ${r.failed} due action(s) stopped.`,
  );
  return 0;
}

const USAGE = [
  "Usage:",
  "  pnpm consent:approve [<action id> [--full] | --after <action id>]",
  "  pnpm consent:deny [<action id> [--full] | --after <action id>]",
  "  pnpm consent:cancel [<action id> [--full] | --after <action id>]",
  "  pnpm consent:kill-switch [status|on|off]",
  "  pnpm consent:revisions [<revision id> [confirm|reject]]",
  "  pnpm consent:gateways [<gateway id> confirm|revoke]",
];
const isId = (s: string | undefined): s is string => Ulid.safeParse(s).success;

/** The command `argv` names, or undefined for a usage error. Ids are checked before any call. */
function command(argv: string[]): ((io: Io) => Promise<Exit>) | undefined {
  // --full (approve, deny and cancel with an id only): nothing in the params is cut.
  const full = argv.includes("--full");
  const [name, a, b, ...extra] = argv.filter((arg) => arg !== "--full");
  if (extra.length) return undefined;
  const onAction = name === "approve" || name === "deny" || name === "cancel";
  if (full && !(onAction && isId(a) && !b)) return undefined;
  switch (name) {
    case "approve":
    case "deny":
    case "cancel":
      if (a === "--after")
        return isId(b) ? (io) => listHeld(io, name, b) : undefined;
      if (b !== undefined) return undefined;
      if (a === undefined) return (io) => listHeld(io, name);
      return isId(a) ? (io) => decideAction(io, name, a, full) : undefined;
    case "kill-switch":
      if (b !== undefined) return undefined;
      if (a === undefined || a === "status" || a === "on" || a === "off")
        return (io) => killSwitch(io, a ?? "status");
      return undefined;
    case "revisions":
      if (a === undefined) return (io) => revisions(io);
      if (!isId(a)) return undefined;
      if (b === undefined) return (io) => revisions(io, a);
      return b === "confirm" || b === "reject"
        ? (io) => revisions(io, a, b)
        : undefined;
    case "gateways":
      if (a === undefined) return (io) => gateways(io);
      return isId(a) && (b === "confirm" || b === "revoke")
        ? (io) => gateways(io, a, b)
        : undefined;
    default:
      return undefined;
  }
}

/**
 * Runs one CLI command (argv after `approve.js`). 0 done, 1 refused or not confirmed, 2 usage,
 * 130 stopped at a prompt (Ctrl-C or EOF): nothing sent.
 */
export async function run(argv: string[], io: Io): Promise<Exit> {
  // The last guard: every line and every question goes through forTerminal once more, so no
  // print path can skip it (each field was already made safe, with its own length cap). With
  // --full no line is cut: the terminal wraps it.
  const max = argv.includes("--full") ? Number.POSITIVE_INFINITY : LINE_MAX;
  const guarded: Io = {
    ...io,
    print: (line) => io.print(forTerminal(line, max)),
    ask: (question) => io.ask(forTerminal(question, LINE_MAX)),
  };
  const chosen = command(argv);
  if (!chosen) {
    for (const line of USAGE) guarded.print(line);
    return 2;
  }
  try {
    return await chosen(guarded);
  } catch (err) {
    if (err instanceof PromptAborted) {
      guarded.print("Stopped: nothing was sent.");
      return ABORTED_EXIT;
    }
    guarded.print(
      err instanceof ApiError
        ? `Nothing changed: ${err.reason ?? err.message}`
        : forTerminal(err instanceof Error ? err.message : "Failed", 500),
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const main = async () => {
    const api = approverClient(
      process.env.CONSENT_API_URL ?? "http://127.0.0.1:3001",
      readKeyFile("CONSENT_APPROVER_SECRET_FILE", approverSecretFile()),
    );
    // Ctrl-C stops the whole run (exit 130); whether a POST was under way decides what it says.
    let posting = 0;
    const call: Call = async (method, path, body) => {
      if (method === "POST") posting++;
      try {
        return await api(method, path, body);
      } finally {
        if (method === "POST") posting--;
      }
    };
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    stopOnCtrlC(rl, {
      posting: () => posting > 0,
      print: (line) => console.log(`\n${line}`),
      exit: (code) => process.exit(code),
    });
    try {
      process.exitCode = await run(process.argv.slice(2), {
        call,
        ask: (q) => askLine(rl, q),
        print: (line) => console.log(line),
        interactive: Boolean(process.stdin.isTTY),
      });
    } finally {
      rl.close();
    }
  };
  main().catch((err: unknown) => {
    console.error(
      forTerminal(err instanceof Error ? err.message : "Failed", 500),
    );
    process.exitCode = 1;
  });
}
