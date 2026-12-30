import { createHash } from "node:crypto";
import {
  HOST_NAME,
  type Provenance,
  bareHost,
  decodings,
  hostOf,
  hostsIn,
  nfkc,
} from "@consent-layer/core";

/**
 * A value as provenance_detail names it, never quoted: its first three characters, its length and
 * the start of its sha256 (`hac…, 12 chars, #1f3a9c`), enough to tell two apart, not to read one.
 * The detail is in the gateway's log, the actions row, the audit log and the reason the agent sees.
 */
export function fingerprint(value: string): string {
  const chars = Array.from(value);
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 6);
  return `${chars.slice(0, 3).join("")}…, ${chars.length} chars, #${hash}`;
}

/** A client sets this in a tools/call request's `_meta` to the id of the current user turn. */
export const USER_TURN_META_KEY = "consent-layer/user_turn";

/** PROMPTS.md P1.3: params with ">20-char substrings" of untrusted content count as copied. */
const SHINGLE = 21;
const BASE = 257;
let POW = 1;
for (let i = 1; i < SHINGLE; i++) POW = Math.imul(POW, BASE) >>> 0;

const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;
// Each run of characters is read once (the lookbehind), so a long one takes linear time.
const EMAIL =
  /(?<![\p{L}\p{N}\p{M}._%+-])[\p{L}\p{N}\p{M}._%+-]+@(?:\[[^\]\s]{1,64}\]|(?:[\p{L}\p{N}\p{M}-]+\.)+(?:xn--[a-z0-9-]+|\p{L}[\p{L}\p{M}]+))/gu;
/**
 * A host in a text, also without "https://" before it. It starts only where no character of a name
 * is before it: from each start the search reads to the end of the name.
 */
const HOST = new RegExp(`(?<![\\p{L}\\p{N}\\p{M}._-])${HOST_NAME}`, "gu");
/** "notes.md" looks like a host. It counts only in a param with such a name. */
const HOST_PARAM = /ur[il]|host|domain|site|link|server|endpoint|webhook/i;
const MAX_REMEMBERED_ADDRESSES = 50_000;
/** Of one result, or of one call's params: more is not read, and then nothing is ruled out. */
const MAX_CHARS = 2_000_000;
const MAX_PARAM_STRINGS = 10_000;
const MAX_PARAM_DEPTH = 32;

export interface ProvenanceOptions {
  /**
   * How many tool calls after reading untrusted content stay tainted. Undefined (default): until
   * the client signals a new user turn. 0: no session taint, only copy detection.
   */
  taint_calls?: number;
  /**
   * For a client that never signals a turn: how long after the newest result the session taint
   * ends. Undefined (default): never. Copies stay untrusted either way.
   */
  taint_minutes?: number;
  /** Characters of one tool result that are scanned. */
  max_result_chars?: number;
  /** Characters of untrusted text remembered per session for copy detection (oldest go first). */
  max_session_chars?: number;
}

export interface ProvenanceCheck {
  provenance: Provenance;
  /** Why the call counts as untrusted; never quotes copied text, only addresses and hosts. */
  detail?: string;
}

interface Remembered {
  source: string;
  chars: number;
  shingles: number[];
}

interface Session {
  taint?: { source: string; remaining: number; at: number; turn?: string };
  turn?: string;
  results: Remembered[];
  /** The latest result with this run of characters. */
  shingles: Map<number, Remembered>;
  chars: number;
  /** There was more than it can remember: an address that it does not know is not a new one. */
  forgot: boolean;
  emails: Map<string, string>;
  hosts: Map<string, string>;
}

const normalize = (text: string) =>
  nfkc(text)
    .replace(INVISIBLE, "")
    .replaceAll("。", ".")
    .toLowerCase()
    .replace(/\s+/g, " ");

/** Quotes and spaces around the `@` are no other address. */
const joined = (text: string) => text.replace(/ ?"? ?@ ?/g, "@");
/** Every address in a normalised text. A host with accents is written as programs write it. */
const emailsIn = (text: string) =>
  Array.from(joined(text).matchAll(EMAIL), ([it]) => {
    if (/^[\x20-\x7e]*$/.test(it)) return it;
    const at = it.lastIndexOf("@") + 1;
    return it.slice(0, at) + (hostOf(it.slice(at)) ?? it.slice(at));
  });
/** What follows a host's name if it is an address: `/`, `:443/` or `?`. */
const pageAfter = (text: string, end: number) =>
  /^\.?(?::\d{1,5})?[/\\?]/.exec(text.slice(end, end + 8))?.[0] ?? "";
/** `me@x.example/page` is no email address: it stays. */
const withoutEmails = (text: string) =>
  joined(text).replace(EMAIL, (it, at: number, all: string) =>
    pageAfter(all, at + it.length) ? it : " ",
  );

/** The text as the model reads it, and also decoded. */
const readings = (text: string) => decodings(text).map(normalize);

/** Rabin-Karp hashes of every SHINGLE-character window. Collisions only over-taint (safe). */
function* shingleHashes(text: string): Generator<number> {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    if (i >= SHINGLE)
      hash = (hash - Math.imul(text.charCodeAt(i - SHINGLE), POW)) >>> 0;
    hash = (Math.imul(hash, BASE) + text.charCodeAt(i)) >>> 0;
    if (i >= SHINGLE - 1) yield hash;
  }
}

/** False if an older one had to go. */
const remember = (map: Map<string, string>, found: string, source: string) => {
  // A copy: the match itself would keep the whole result in memory.
  const key = Buffer.from(found).toString();
  map.delete(key);
  map.set(key, source);
  return (
    map.size <= MAX_REMEMBERED_ADDRESSES ||
    !map.delete(map.keys().next().value as string)
  );
};

/** Every string in `value` and every key, until `each` says that it is enough. */
function walkStrings(
  value: unknown,
  each: (text: string) => boolean,
  depth = 0,
): boolean {
  if (typeof value === "string") return each(value);
  if (typeof value !== "object" || value === null) return true;
  if (depth > MAX_PARAM_DEPTH) return false;
  return Object.entries(value).every(
    ([key, item]) =>
      (Array.isArray(value) || each(key)) && walkStrings(item, each, depth + 1),
  );
}

/**
 * What an MCP tool result puts in front of the model: every string in it but pictures and other
 * encoded data. `all` is false if there is more than fits.
 */
export function resultText(result: {
  content?: unknown;
  structuredContent?: unknown;
}): { text: string; all: boolean } {
  const parts: string[] = [];
  let left = MAX_CHARS;
  const add = (text: string) => {
    parts.push(text.slice(0, left));
    left -= text.length + 1;
    return left > 0;
  };
  const content: unknown[] = Array.isArray(result.content)
    ? (result.content as unknown[])
    : [];
  /** Not the type, or the data of a picture or a sound. A file can be text. */
  const strings = (item: unknown) =>
    Object.entries(item ?? {}).every(([key, value]) =>
      key === "blob" && typeof value === "string"
        ? add(Buffer.from(value, "base64").toString("utf8"))
        : ["type", "data", "resource"].includes(key) || walkStrings(value, add),
    );
  const all = content.every(
    (item) =>
      strings(item) &&
      strings((item as { resource?: unknown } | null)?.resource),
  );
  return {
    all: all && walkStrings(result.structuredContent, add),
    text: parts.filter(Boolean).join("\n"),
  };
}

/** [top-level param name, string] for every string in the params; `all` is false if too many. */
function paramStrings(params: Record<string, unknown>) {
  const found: [string, string][] = [];
  let left = MAX_CHARS;
  const all = Object.entries(params).every(([name, value]) =>
    walkStrings(value, (text) => {
      found.push([name, text]);
      left -= text.length;
      return left > 0 && found.length < MAX_PARAM_STRINGS;
    }),
  );
  return { found, all };
}

/**
 * Per-session provenance (PROMPTS.md P1.3). Content returned by tool calls is untrusted: after a
 * result arrives, the session is tainted for the next `taint_calls` calls (default: until a new
 * user turn). Separately, and across turns, a call whose params contain an email address, URL host
 * or 21+ character run of text from earlier results is untrusted on its own. A heuristic, not a
 * guarantee: see docs/provenance.md.
 */
export function createProvenanceTracker(
  {
    taint_calls,
    taint_minutes = Number.POSITIVE_INFINITY,
    max_result_chars = 32_000,
    max_session_chars = 256_000,
  }: ProvenanceOptions = {},
  now: () => number = Date.now,
) {
  const sessions = new Map<string, Session>();
  const sessionFor = (key: string) => {
    let session = sessions.get(key);
    if (!session) {
      session = {
        results: [],
        shingles: new Map(),
        chars: 0,
        emails: new Map(),
        hosts: new Map(),
        forgot: false,
      };
      sessions.set(key, session);
    }
    return session;
  };

  function copiedFrom(
    session: Session,
    params: Record<string, unknown>,
  ): string | undefined {
    const { found, all } = paramStrings(params);
    if (!all && session.results.length > 0)
      return "it has too many values, or too long ones, to compare them with what the agent read";
    const forgotten = (what: string, name: string) =>
      `the agent read too many addresses to know if the ${what} in "${name}" is one of them`;
    const texts = found.flatMap(([name, raw]) =>
      readings(raw).map((text) => ({ name, raw, text })),
    );
    for (const { name, raw, text } of texts) {
      for (const email of emailsIn(text)) {
        const source = session.emails.get(email);
        if (source)
          return `an email address in "${name}" (${fingerprint(email)}) appeared in the result of ${source}`;
        if (session.forgot) return forgotten("email address", name);
      }
      // Programs leave line breaks and tabs in an address out.
      const hosts = hostsIn(raw.replace(/[\t\r\n]/g, "")).concat(hostsIn(text));
      // Also in a sentence. An address after an "@" was compared above, as a whole.
      const rest = withoutEmails(text);
      for (const { 0: it, index } of rest.matchAll(HOST)) {
        // `evil.sh/x` is an address, `evil.sh` can be a file.
        const page = pageAfter(rest, index + it.length);
        hosts.push(bareHost(it + page)?.host ?? "");
      }
      if (HOST_PARAM.test(name)) hosts.push(hostOf(text.trim()) ?? "");
      for (const host of hosts.filter(Boolean)) {
        const source = session.hosts.get(host);
        if (source)
          return `a web address in "${name}" (${fingerprint(host)}) appeared in the result of ${source}`;
        if (session.forgot) return forgotten("web address", name);
      }
      for (const hash of shingleHashes(text)) {
        const match = session.shingles.get(hash);
        if (match)
          return `text in "${name}" was copied from the result of ${match.source}`;
      }
    }
    return undefined;
  }

  return {
    /** Provenance of a call about to be decided. Counts the call against the session taint. */
    check(
      key: string,
      params: Record<string, unknown>,
      turn?: string,
    ): ProvenanceCheck {
      const session = sessionFor(key);
      if (turn !== undefined) {
        // A new user turn clears the session taint, but only when both turns are known.
        if (session.taint?.turn !== undefined && session.taint.turn !== turn) {
          session.taint = undefined;
        }
        session.turn = turn;
      }
      if (session.taint && now() - session.taint.at > taint_minutes * 60_000)
        session.taint = undefined;
      const copied = copiedFrom(session, params);
      let tainted: string | undefined;
      if (session.taint) {
        tainted = `it came after the agent read the result of ${session.taint.source}`;
        session.taint.remaining -= 1;
        if (session.taint.remaining <= 0) session.taint = undefined;
      }
      const detail = copied ?? tainted;
      return detail
        ? { provenance: "untrusted_content", detail }
        : { provenance: "agent" };
    },

    /** Remembers a tool result as untrusted content. */
    record(
      key: string,
      source: string,
      result: { content?: unknown; structuredContent?: unknown },
      turn?: string,
    ) {
      const read = resultText(result);
      const text = normalize(read.text);
      // A picture has no text that we could compare, but the model reads it too.
      const other =
        Array.isArray(result.content) &&
        result.content.some(
          (it) => (it as { type?: unknown })?.type !== "text",
        );
      if (text.trim() === "" && !other) return;
      const session = sessionFor(key);
      const calls = taint_calls ?? Number.POSITIVE_INFINITY;
      if (calls > 0)
        session.taint = {
          source,
          remaining: calls,
          at: now(),
          turn: turn ?? session.turn,
        };

      if (!read.all) session.forgot = true;
      const seen = readings(read.text).join("\n");
      // Each one once: an answer can repeat one address a hundred thousand times.
      for (const email of new Set(emailsIn(seen)))
        if (!remember(session.emails, email, source)) session.forgot = true;
      const named = Array.from(seen.matchAll(HOST), ([it]) => hostOf(it));
      for (const host of new Set([...hostsIn(seen), ...named]))
        if (host && !remember(session.hosts, host, source))
          session.forgot = true;
      const start = text.slice(0, max_result_chars);
      const remembered: Remembered = {
        source,
        chars: start.length,
        shingles: [...shingleHashes(start)],
      };
      for (const hash of remembered.shingles)
        session.shingles.set(hash, remembered);
      session.results.push(remembered);
      session.chars += start.length;
      while (session.chars > max_session_chars && session.results.length > 1) {
        const oldest = session.results.shift();
        session.chars -= oldest?.chars ?? 0;
        for (const hash of oldest?.shingles ?? [])
          if (session.shingles.get(hash) === oldest)
            session.shingles.delete(hash);
      }
    },
  };
}

export type ProvenanceTracker = ReturnType<typeof createProvenanceTracker>;
