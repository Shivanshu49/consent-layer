/**
 * The summary line of an action: "Send message with 14 PDF attachments to 1 address outside your
 * domain". It is made of counts and fixed words. Nothing in it is text that the agent or the params
 * chose, except the tool's name from its action id, so it can be stored and shown as it is.
 */
import { z } from "zod";
import { tokenize } from "./manifest.js";
import { valuesOf } from "./policy.js";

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

const RECIPIENTS =
  /^(to|cc|bcc|(to|cc|bcc)?recipients?|attendees|invitees|guests)$/;
const ATTACHMENTS = /^(attachments?|fileids)$/;
const FILES = /^(files|paths|filepaths)$/;
// One @ and a plain domain: `a@evil.com/x.mycompany.com` is not an address that we can judge.
const ADDRESS = /^[^\s@]+@[\p{L}\p{N}\p{M}.-]+$/u;
/** Longer than this as JSON: counted as one recipient that cannot be read. */
const MAX_RECIPIENTS = 100_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The params with a name that `names` matches: at the top, or one level down (`message: { to }`). */
function valuesNamed(params: Record<string, unknown>, names: RegExp) {
  const named = (o: Record<string, unknown>) =>
    Object.entries(o)
      .filter(([k]) => names.test(k.toLowerCase().replace(/[_-]/g, "")))
      .map(([, value]) => value);
  return [
    ...named(params),
    ...Object.values(params).filter(isRecord).flatMap(named),
  ];
}

/** Who gets it: each address once, normalised, and how many recipients are not an address. */
export function recipientsOf(params: Record<string, unknown>): {
  addresses: string[];
  unread: number;
} {
  const addresses = new Set<string>();
  let unread = 0;
  for (const value of valuesNamed(params, RECIPIENTS)) {
    if ((JSON.stringify(value) ?? "").length > MAX_RECIPIENTS) {
      unread++;
      continue;
    }
    for (const item of valuesOf(value))
      if (typeof item === "string" && ADDRESS.test(item)) addresses.add(item);
      else unread++;
  }
  return { addresses: [...addresses], unread };
}

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;
const lengthOf = (value: unknown) =>
  Array.isArray(value) ? value.length : value ? 1 : 0;

/** "PDF" if every attachment has that extension, else nothing. */
function sameType(values: unknown[]): string {
  const types = new Set(
    values.flat().map((item) => {
      const name = isRecord(item)
        ? (item.filename ?? item.name ?? item.path)
        : item;
      return typeof name === "string"
        ? /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toUpperCase()
        : undefined;
    }),
  );
  const [type] = types;
  return types.size === 1 && type ? `${type} ` : "";
}

/** The line, or null if the action's name already says everything. */
export function summarize({
  action,
  params,
  my_domains,
  provenance,
  first_time = 0,
}: {
  action: string;
  params: Record<string, unknown>;
  /** The user's own domains (`my_domains` in the config). Empty: nothing is called outside. */
  my_domains: readonly string[];
  provenance?: string;
  /** How many of recipientsOf's addresses never got anything the user let through. */
  first_time?: number;
}): string | null {
  const [server = "", ...rest] = action.split(".");
  const name = tokenize(rest.join(" "))
    .filter((word, i) => i > 0 || word !== server)
    .join(" ")
    .slice(0, 60);
  const { addresses, unread } = recipientsOf(params);
  const mine = my_domains.map((d) => d.toLowerCase());
  const outside = mine.length
    ? addresses.filter((address) => {
        const domain = address.slice(address.indexOf("@") + 1);
        return !mine.some((d) => domain === d || domain.endsWith(`.${d}`));
      }).length
    : 0;
  const attached = valuesNamed(params, ATTACHMENTS);
  const attachments = attached.reduce<number>((n, v) => n + lengthOf(v), 0);
  const files = valuesNamed(params, FILES).reduce<number>(
    (n, v) => n + lengthOf(v),
    0,
  );
  const draft = valuesNamed(params, /^draftid$/).some(Boolean);

  let line = "";
  if (attachments)
    line += ` with ${count(attachments, `${sameType(attached)}attachment`)}`;
  if (addresses.length) {
    line += ` to ${count(addresses.length, "address", "addresses")}`;
    if (addresses.length === 1)
      line += `${outside ? " outside your domain" : ""}${first_time ? `${outside ? "," : ""} for the first time` : ""}`;
    else if (outside || first_time)
      line += ` (${[outside && `${outside} outside your domain`, first_time && `${first_time} for the first time`].filter(Boolean).join(", ")})`;
  }
  if (unread)
    line += `${addresses.length ? " and" : " to"} ${count(unread, "recipient")} that Consent Layer can't read`;
  if (files) line += `: ${count(files, "file")}`;
  if (draft) line += ": a saved draft, its recipients are not in this call";
  if (!line) return null;
  if (provenance === "untrusted_content")
    line += ", asked for by content the agent read";
  return name.charAt(0).toUpperCase() + name.slice(1) + line;
}
