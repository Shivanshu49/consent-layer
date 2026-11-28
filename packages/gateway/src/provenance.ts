import { createHash } from "node:crypto";
import type { Provenance } from "@consent-layer/core";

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

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/g;
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`)\]]+/g;
const MAX_REMEMBERED_ADDRESSES = 5000;
const MAX_PARAM_STRINGS = 200;
const MAX_PARAM_CHARS = 10_000;

export interface ProvenanceOptions {
  /**
   * How many tool calls after reading untrusted content stay tainted. Undefined (default): until
   * the client signals a new user turn. 0: no session taint, only copy detection.
   */
  taint_calls?: number;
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
  shingles: Set<number>;
}

interface Session {
  taint?: { source: string; remaining: number; turn?: string };
  turn?: string;
  results: Remembered[];
  chars: number;
  emails: Map<string, string>;
  hosts: Map<string, string>;
}

const normalize = (text: string) =>
  text
    .normalize("NFKC")
    .replace(ZERO_WIDTH, "")
    .toLowerCase()
    .replace(/\s+/g, " ");

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
};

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

const remember = (map: Map<string, string>, key: string, source: string) => {
  map.delete(key);
  map.set(key, source);
  if (map.size > MAX_REMEMBERED_ADDRESSES)
    map.delete(map.keys().next().value as string);
};

/** The text an MCP tool result puts in front of the model: text, embedded resources, links, JSON. */
export function resultText(result: {
  content?: unknown;
  structuredContent?: unknown;
}): string {
  const parts: string[] = [];
  const content: unknown[] = Array.isArray(result.content)
    ? (result.content as unknown[])
    : [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const { text, uri, resource } = item as {
      text?: unknown;
      uri?: unknown;
      resource?: unknown;
    };
    if (typeof text === "string") parts.push(text);
    if (typeof uri === "string") parts.push(uri);
    if (resource && typeof resource === "object") {
      const embedded = resource as { text?: unknown; uri?: unknown };
      if (typeof embedded.text === "string") parts.push(embedded.text);
      if (typeof embedded.uri === "string") parts.push(embedded.uri);
    }
  }
  if (result.structuredContent !== undefined)
    parts.push(JSON.stringify(result.structuredContent));
  return parts.join("\n");
}

/** [top-level param name, string] for every string in the params, nested ones included. */
function paramStrings(params: Record<string, unknown>): [string, string][] {
  const found: [string, string][] = [];
  const walk = (value: unknown, name: string, depth: number) => {
    if (found.length >= MAX_PARAM_STRINGS) return;
    if (typeof value === "string")
      found.push([name, value.slice(0, MAX_PARAM_CHARS)]);
    else if (value && typeof value === "object" && depth < 5) {
      for (const item of Object.values(value)) walk(item, name, depth + 1);
    }
  };
  for (const [name, value] of Object.entries(params)) walk(value, name, 0);
  return found;
}

/**
 * Per-session provenance (PROMPTS.md P1.3). Content returned by tool calls is untrusted: after a
 * result arrives, the session is tainted for the next `taint_calls` calls (default: until a new
 * user turn). Separately, and across turns, a call whose params contain an email address, URL host
 * or 21+ character run of text from earlier results is untrusted on its own. A heuristic, not a
 * guarantee: see docs/provenance.md.
 */
export function createProvenanceTracker({
  taint_calls,
  max_result_chars = 32_000,
  max_session_chars = 256_000,
}: ProvenanceOptions = {}) {
  const sessions = new Map<string, Session>();
  const sessionFor = (key: string) => {
    let session = sessions.get(key);
    if (!session) {
      session = { results: [], chars: 0, emails: new Map(), hosts: new Map() };
      sessions.set(key, session);
    }
    return session;
  };

  function copiedFrom(
    session: Session,
    params: Record<string, unknown>,
  ): string | undefined {
    for (const [name, raw] of paramStrings(params)) {
      const text = normalize(raw);
      for (const [email] of text.matchAll(EMAIL)) {
        const source = session.emails.get(email);
        if (source)
          return `an email address in "${name}" (${fingerprint(email)}) appeared in the result of ${source}`;
      }
      for (const [url] of text.matchAll(URL_PATTERN)) {
        const host = hostOf(url);
        const source = host && session.hosts.get(host);
        if (source)
          return `a web address in "${name}" (${fingerprint(host)}) appeared in the result of ${source}`;
      }
      for (const hash of shingleHashes(text)) {
        const match = session.results.find((r) => r.shingles.has(hash));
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
      const text = normalize(resultText(result).slice(0, max_result_chars));
      if (text.trim() === "") return;
      const session = sessionFor(key);
      const calls = taint_calls ?? Number.POSITIVE_INFINITY;
      if (calls > 0)
        session.taint = {
          source,
          remaining: calls,
          turn: turn ?? session.turn,
        };

      for (const [email] of text.matchAll(EMAIL))
        remember(session.emails, email, source);
      for (const [url] of text.matchAll(URL_PATTERN)) {
        const host = hostOf(url);
        if (host) remember(session.hosts, host, source);
      }
      session.results.push({
        source,
        chars: text.length,
        shingles: new Set(shingleHashes(text)),
      });
      session.chars += text.length;
      while (session.chars > max_session_chars && session.results.length > 1) {
        const oldest = session.results.shift();
        session.chars -= oldest?.chars ?? 0;
      }
    },
  };
}

export type ProvenanceTracker = ReturnType<typeof createProvenanceTracker>;
