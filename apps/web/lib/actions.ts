import { command } from "./command";
import { STATUS_WORDS } from "@consent-layer/core/action-words";
import { HOOK_WAITING } from "@consent-layer/core/describe";
import * as z from "zod/mini";
// Also sets Zod's jitless mode (the CSP blocks its eval probe) before any schema here parses.
import { plain } from "./api";

export { plain };

/** The API's ids: a command the person pastes into their shell carries only one of these. */
export const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Longest text shown, in characters, for each kind of field the API sends. */
export const CAP = {
  name: 200,
  value: 400,
  reason: 600,
  message: 300,
} as const;

/** Who approved it so far, if more than one person must (docs/teams.md). */
export const ApprovalsSchema = z.object({
  needed: z.int(),
  by: z.array(z.string()),
  /** The one who is signed in did. */
  you: z.boolean(),
});
export type Approvals = z.infer<typeof ApprovalsSchema>;

/** An action as GET /actions sends it (never params). */
export const ActionSchema = z.looseObject({
  id: z.string().check(z.regex(ULID)),
  hook: z.optional(z.boolean()),
  agent: z.string(),
  server: z.string(),
  tool: z.string(),
  action: z.string(),
  risk: z.int().check(z.gte(0), z.lte(3)),
  provenance: z.string(),
  provenance_detail: z.nullable(z.string()),
  decision: z.string(),
  rule_id: z.string(),
  reason: z.string(),
  status: z.string(),
  status_reason: z.nullable(z.string()),
  summary: z.nullish(z.string()),
  params_preview: z.unknown(),
  created_at: z.nullable(z.string()),
  execute_at: z.nullable(z.string()),
  expires_at: z.nullable(z.string()),
  /** The action that this one reverses. */
  reverts: z.optional(z.string().check(z.regex(ULID))),
  /**
   * How far the revert of this one is (`ready`, `asked`, `unanswered`, `proposed`), and the last
   * one's status.
   */
  revert: z.optional(
    z.object({ state: z.string(), status: z.nullable(z.string()) }),
  ),
  approvals: z.optional(ApprovalsSchema),
});
export type Action = z.infer<typeof ActionSchema>;
export const ActionListSchema = z.array(ActionSchema);

/** GET /actions/:id/params: every held param, decrypted (a paired phone's request proof only). */
export const ParamsSchema = z.discriminatedUnion("held", [
  z.object({ held: z.literal(false) }),
  z.object({
    held: z.literal(true),
    params: z.record(z.string(), z.unknown()),
    secrets_files: z.optional(z.array(z.string())),
    omitted: z.optional(z.int().check(z.gt(0))),
  }),
]);
export type Params = z.infer<typeof ParamsSchema>;

const REDACTED = "[redacted]";
const MORE = /^…\(\+(\d+) more\)$/;
/**
 * Anything but printable ASCII, the CLI's test: a look-alike letter, and also a control character
 * or escape sequence that plain() removes, text and all (`ESC ] … BEL` hides whatever is inside).
 */
const UNUSUAL = /[^\x20-\x7e]/;
const MAX_ROWS = 50;
const MAX_DEPTH = 32;
const LABELS = new Map([
  ["to", "Recipient"],
  ["cc", "Cc"],
  ["bcc", "Bcc"],
  ["subject", "Subject"],
  ["attachments", "Attachments"],
  ["channel", "Channel"],
  ["path", "Path"],
  ["amount", "Amount"],
]);

export interface PreviewRow {
  label: string;
  value: string;
  /**
   * The value or any key on its path, as the API sent it, has a character outside printable
   * ASCII: a look-alike letter, a line break, or a control character or escape sequence the page
   * removed (with any text inside it). Keys inside a param are the agent's, so they are checked
   * like values. The API's own cut markers in a value (a trailing `…`, `…(+N more)`) do not
   * count: a typed trailing `…` looks the same, and the terminal spells it out.
   */
  unusual: boolean;
  /** Words under the value: what the page does not show and where to see it. */
  note?: string;
}
export interface Preview {
  rows: PreviewRow[];
  /** `[redacted]` values: never shown. */
  hidden: number;
  /** Values cut short: by the API (`…`, `…(+N more)`) or by this page's own cap. */
  cut: number;
  /** Rows past the first MAX_ROWS. */
  more: number;
  /** Nothing to show: the tool has no manifest. */
  noManifest: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function flatten(
  value: unknown,
  path: string,
  depth: number,
  out: [string, unknown][],
) {
  if (Array.isArray(value) && depth < MAX_DEPTH && value.length > 0)
    value.forEach((item, i) => flatten(item, `${path}[${i}]`, depth + 1, out));
  else if (isObject(value) && depth < MAX_DEPTH && Object.keys(value).length)
    for (const [key, item] of Object.entries(value))
      flatten(item, path ? `${path}.${key}` : key, depth + 1, out);
  else out.push([path, value]);
}

/** `to` is Recipient, `to[0]` Recipient 1; anything else keeps its path. */
function labelFor(path: string): string {
  const key = /^[^.[]*/.exec(path)?.[0] ?? path;
  const label = LABELS.get(key);
  if (!label) return path;
  if (path === key) return label;
  const item = /^\[(\d+)\]$/.exec(path.slice(key.length));
  return item ? `${label} ${Number(item[1]) + 1}` : path;
}

/**
 * The rows of an action's preview table (the manifest's `params_preview`, already redacted by
 * the API), with what it could not show counted: hidden fields, cut values, rows past 50.
 */
export function previewRows(preview: unknown): Preview {
  const leaves: [string, unknown][] = [];
  let attachments: number | undefined;
  if (isObject(preview))
    for (const [key, value] of Object.entries(preview)) {
      if (key === "attachments" && Array.isArray(value))
        attachments = value.reduce<number>((n, item) => {
          const more = typeof item === "string" ? MORE.exec(item) : null;
          return n + (more ? Number(more[1]) : 1);
        }, 0);
      else flatten(value, key, 1, leaves);
    }
  else if (preview !== null && preview !== undefined)
    flatten(preview, "", 0, leaves);

  const all: PreviewRow[] = [];
  let hidden = 0;
  let cut = 0;
  for (const [path, value] of leaves) {
    const text =
      typeof value === "string"
        ? value
        : value !== null && typeof value === "object"
          ? JSON.stringify(value)
          : String(value);
    if (text === REDACTED) {
      hidden++;
      continue;
    }
    const shown = plain(text, CAP.value);
    if (
      text.endsWith("…") ||
      MORE.test(text) ||
      shown !== plain(text, Number.POSITIVE_INFINITY)
    )
      cut++;
    all.push({
      label: plain(labelFor(path), CAP.name),
      value: shown,
      // The path joins the keys with ASCII (`.`, `[0]`): testing it tests every key on it.
      unusual:
        UNUSUAL.test(path) ||
        (!MORE.test(text) && UNUSUAL.test(text.replace(/…$/, ""))),
    });
  }
  if (attachments !== undefined)
    all.push({
      label: "Attachments",
      value: String(attachments),
      unusual: false,
      note: "File names: check in the terminal.",
    });
  const onlyParams =
    isObject(preview) &&
    Object.keys(preview).length === 1 &&
    preview["(params)"] === REDACTED;
  return {
    rows: all.slice(0, MAX_ROWS),
    hidden,
    cut,
    more: Math.max(0, all.length - MAX_ROWS),
    noManifest: onlyParams || (all.length === 0 && hidden === 0),
  };
}

/** Time left as m:ss, or h:mm:ss from an hour, rounded up to the second; never negative. */
export function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

const MARKS = [
  [0, "end"],
  [60_000, "1 minute"],
  [300_000, "5 minutes"],
] as const;

/**
 * The point a countdown passed between two ticks (time left before and now), for screen readers:
 * the lowest of zero, 1 minute and 5 minutes, so a long jump says only the latest.
 */
export function crossing(
  before: number,
  now: number,
): "5 minutes" | "1 minute" | "end" | undefined {
  return MARKS.find(([mark]) => before > mark && mark >= now)?.[1];
}

/** What happened to an action no longer waiting: "Expired. Nothing was run." only from a read. */
export function outcome(now: Action): string {
  if (now.status === "expired") return "Expired. Nothing was run.";
  if (now.hook && now.status === "executing")
    return `It is now ${HOOK_WAITING}.`;
  const words = STATUS_WORDS.get(now.status) ?? plain(now.status, CAP.name);
  const why = now.status_reason
    ? ` (${plain(now.status_reason, CAP.reason)})`
    : "";
  return `It is now ${words}${why}.`;
}

/** The revert of this action is under way: it can change without a new action. */
export const revertOpen = ({ revert }: Pick<Action, "revert">) =>
  revert?.state === "asked" ||
  (revert?.state === "proposed" && revert.status !== "done");

/**
 * Deny is the standout when content the agent read asked, a value needs review, or a revert has
 * something that you did not press or choose yourself (its detail says what).
 */
export const denyFirst = (
  a: Pick<Action, "provenance" | "rule_id" | "reverts" | "provenance_detail">,
) =>
  a.provenance === "untrusted_content" ||
  Boolean(a.reverts && a.provenance_detail) ||
  a.rule_id === "needs_review" ||
  a.rule_id === "gateway_review" ||
  a.rule_id === "tool_review";

/** True for one of the API's action ids (a ULID). */
export const isActionId = (id: string) => ULID.test(id);

/** The command that approves an action in the terminal. Only a ULID goes into it. */
export function approveCommand(id: string): string {
  if (!ULID.test(id)) throw new Error("not an action id");
  return command(`approve ${id}`);
}

/** GET /agents: the first 200 agents, sorted, and whether there are more. */
export const AgentsSchema = z.object({
  agents: z.array(z.string()),
  truncated: z.boolean(),
});

/** GET /audit/verify. */
export const VerifyReportSchema = z.looseObject({
  valid: z.boolean(),
  events: z.int(),
  checkpoints: z.int(),
  first_broken: z.nullable(
    z.looseObject({ seq: z.int(), problem: z.string() }),
  ),
  problems: z.array(z.string()),
  warnings: z.array(z.string()),
});
export type VerifyReport = z.infer<typeof VerifyReportSchema>;

/**
 * A fresh read of the newest page, merged with the older pages already loaded: the new page
 * first, then every loaded row after its last one. The API lists actions in the order in which it
 * stored them, so a new one is always at the top. A full page without a loaded row at its end may
 * have skipped actions between the two, so then only the new page is kept (`reloaded`): "Show
 * older" reads on from it.
 */
export function mergeFirstPage<T extends { id: string }>(
  first: T[],
  loaded: T[],
  pageSize: number,
): { rows: T[]; reloaded: boolean } {
  // Not full: these are all.
  if (first.length < pageSize) return { rows: first, reloaded: false };
  const last = loaded.findIndex((r) => r.id === first.at(-1)!.id);
  return last < 0
    ? { rows: first, reloaded: loaded.length > 0 }
    : { rows: [...first, ...loaded.slice(last + 1)], reloaded: false };
}
