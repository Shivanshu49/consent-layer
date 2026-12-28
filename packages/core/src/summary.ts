/**
 * The summary line of an action: "Send message with 14 PDF attachments to 1 address outside your
 * domain". It is made of counts and fixed words. Nothing in it is text that the agent or the params
 * chose, except the tool's name, so it can be stored and shown as it is.
 */
import { z } from "zod";
import { tokenize } from "./manifest.js";
import { valuesOf } from "./policy.js";

/** Whether an address is in one of the user's own domains, or in a subdomain. */
export const isMine = (
  address: string,
  my_domains: readonly string[],
): boolean => {
  const domain = address.slice(address.indexOf("@") + 1);
  return my_domains.some((d) => domain === d || domain.endsWith(`.${d}`));
};

/** `my_domains` in the config: names only, no @, no wildcard. A subdomain counts as yours too. */
export const MyDomains = z
  .array(
    z
      .string()
      .max(253)
      .regex(
        /^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/,
        'use a lowercase domain such as "mycompany.com"',
      ),
  )
  .max(20);

export const RECIPIENTS =
  /^(to|cc|bcc|(to|cc|bcc)?recipients?|(added)?attendee(s|emails)|invitees|guests)$/;
const ATTACHMENTS = /^(attachments?|fileids)$/;
const FILES = /^(files|paths|filepaths)$/;
// One @ and a plain domain: `a@evil.com/x.mycompany.com` is not an address that we can judge.
const ADDRESS = /^[^\s@]+@[\p{L}\p{N}\p{M}.-]+$/u;
/** Longer than this as JSON: "more recipients than Consent Layer can read". */
const MAX_RECIPIENTS = 100_000;
/** The only file types that the line names: the extension itself is the agent's text. */
const TYPES = new Set(
  "pdf doc docx xls xlsx ppt pptx csv txt md html json xml zip tar gz jpg jpeg png gif svg mp3 mp4 mov ics eml key pem exe".split(
    " ",
  ),
);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The params with a name that `names` matches: at the top, or one level down (`message: { to }`). */
export function valuesNamed(params: Record<string, unknown>, names: RegExp) {
  const named = (o: Record<string, unknown>) =>
    Object.entries(o)
      .filter(([k]) => names.test(k.toLowerCase().replace(/[_-]/g, "")))
      .map(([, value]) => value);
  return [
    ...named(params),
    ...Object.values(params).filter(isRecord).flatMap(named),
  ];
}

export interface Recipients {
  /** Each address once, normalised. */
  addresses: string[];
  /** How many recipients are not an address. */
  unread: number;
  /** There are more, in a value that is too long to read. */
  more: boolean;
}

/** Who gets it. */
export function recipientsOf(params: Record<string, unknown>): Recipients {
  const addresses = new Set<string>();
  let unread = 0;
  let more = false;
  for (const value of valuesNamed(params, RECIPIENTS)) {
    if ((JSON.stringify(value) ?? "").length > MAX_RECIPIENTS) {
      more = true;
      continue;
    }
    for (const item of valuesOf(value))
      if (typeof item === "string" && ADDRESS.test(item)) addresses.add(item);
      else unread++;
  }
  return { addresses: [...addresses], unread, more };
}

/** NaN: there are some, nobody knows how many. */
const count = (n: number, one: string, many = `${one}s`) =>
  Number.isNaN(n) ? many : `${n} ${n === 1 ? one : many}`;
function lengthOf(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  // `{ filename: "a.pdf" }` is one file; `{ "a.ts": …, "b.ts": … }` is a list too.
  if (isRecord(value))
    return ["filename", "name", "path", "content", "fileUrl"].some((key) =>
      Object.hasOwn(value, key),
    )
      ? 1
      : Object.keys(value).length;
  if (typeof value === "string" && /[,;\n]/.test(value)) return Number.NaN;
  return value ? 1 : 0;
}

/** "PDF " if every name of every attachment says so, else nothing. */
function sameType(values: unknown[]): string {
  const types = new Set(
    values.flat().flatMap((item) => {
      const names = isRecord(item)
        ? [item.filename, item.name, item.path].filter((n) => n !== undefined)
        : [item];
      return (names.length ? names : [undefined]).map((name) =>
        typeof name === "string"
          ? /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toLowerCase()
          : undefined,
      );
    }),
  );
  const [type] = types;
  return types.size === 1 && type && TYPES.has(type)
    ? `${type.toUpperCase()} `
    : "";
}

const has = (params: Record<string, unknown>, names: RegExp) =>
  valuesNamed(params, names).some((value) => lengthOf(value) !== 0);

/**
 * Whether the call sends a saved draft: Gmail then ignores the recipients in the call. Slack's
 * `draft_id` is only the draft to delete afterwards.
 */
export const sendsDraft = (
  server: string,
  tool: string,
  params: Record<string, unknown>,
) =>
  !tokenize(`${server} ${tool}`).includes("slack") &&
  tokenize(tool).includes("send") &&
  has(params, /^draftid$/);

/**
 * Whether a reply goes to the people in the original message. It does, unless the call replaces
 * them. Only the exact names count here: a server ignores any other, and we would miss someone.
 */
function repliesToAll(words: string[], params: Record<string, unknown>) {
  const replaces = (name: "to" | "cc") =>
    Object.hasOwn(params, name) &&
    recipientsOf({ to: params[name] }).addresses.length > 0;
  const all = words.includes("all") || has(params, /^replyall$/);
  return (
    words.includes("reply") &&
    has(params, /^messageid$/) &&
    !(replaces("to") && (!all || replaces("cc")))
  );
}

/** Whether the call also reaches people that it does not name. */
export const openTargets = (
  server: string,
  tool: string,
  params: Record<string, unknown>,
): boolean =>
  sendsDraft(server, tool, params) ||
  has(params, /^eventid$/) ||
  repliesToAll(tokenize(tool), params);

/** The line, or null if the action's name already says everything. */
export function summarize({
  server,
  tool,
  params,
  recipients = recipientsOf(params),
  my_domains,
  provenance,
  first_time = 0,
}: {
  server: string;
  /** The tool's own name, not an action id: a server can choose the words of its action id. */
  tool: string;
  params: Record<string, unknown>;
  recipients?: Recipients;
  /** The user's own domains (`my_domains` in the config). Empty: nothing is called outside. */
  my_domains: readonly string[];
  provenance?: string;
  /** How many of recipientsOf's addresses never got anything the user let through. */
  first_time?: number;
}): string | null {
  const words = tokenize(tool).filter((word, i) => i > 0 || word !== server);
  const name = words.join(" ").slice(0, 60);
  const { addresses, unread, more } = recipients;
  const mine = my_domains.map((d) => d.toLowerCase());
  const outside = mine.length
    ? addresses.filter((address) => !isMine(address, mine)).length
    : 0;
  const attached = valuesNamed(params, ATTACHMENTS);
  const attachments = attached.reduce<number>((n, v) => n + lengthOf(v), 0);
  const files = valuesNamed(params, FILES).reduce<number>(
    (n, v) => n + lengthOf(v),
    0,
  );
  const original = repliesToAll(words, params);

  let line = "";
  if (attachments !== 0)
    line += ` with ${count(attachments, `${Number.isNaN(attachments) ? "" : sameType(attached)}attachment`)}`;
  const who: string[] = [];
  if (addresses.length) {
    let known = count(addresses.length, "address", "addresses");
    if (addresses.length === 1)
      known += `${outside ? " outside your domain" : ""}${first_time ? `${outside ? "," : ""} for the first time` : ""}`;
    else if (outside || first_time)
      known += ` (${[outside && `${outside} outside your domain`, first_time && `${first_time} for the first time`].filter(Boolean).join(", ")})`;
    who.push(known);
  }
  if (unread)
    who.push(`${count(unread, "recipient")} that Consent Layer can't read`);
  if (more) who.push("more recipients than Consent Layer can read");
  if (original) who.push("whoever the original message names");
  if (who.length && has(params, /^eventid$/))
    who.push("the guests that the event already has");
  if (who.length)
    line += ` to ${[who.slice(0, -1).join(", "), who.at(-1)].filter(Boolean).join(" and ")}`;
  if (files !== 0) line += `: ${count(files, "file")}`;
  if (sendsDraft(server, tool, params))
    line += ": a saved draft, its recipients are not in this call";
  if (!line) return null;
  if (provenance === "untrusted_content")
    line += ", asked for by content the agent read";
  return name.charAt(0).toUpperCase() + name.slice(1) + line;
}
