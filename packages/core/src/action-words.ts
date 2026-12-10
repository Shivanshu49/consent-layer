/**
 * The words the terminal and the approvals app use for an action's risk, who asked for it and its
 * status, so both say the same thing. Maps, never plain objects: a stored value such as
 * "constructor" must not find a word. No imports: the browser loads this file too.
 */
export const RISK_WORDS: ReadonlyMap<number, string> = new Map([
  [0, "read-only"],
  [1, "draft or local only"],
  [2, "writes, sends or posts"],
  [3, "deletes, pays, shares, changes access or runs commands"],
]);

export const ASKED_BY_WORDS: ReadonlyMap<string, string> = new Map([
  ["user", "you"],
  ["agent", "the agent"],
  ["untrusted_content", "content the agent read (an email, page or file), not you"],
  ["unknown", "unknown (no provenance tracking)"],
]); // prettier-ignore

export const STATUS_WORDS: ReadonlyMap<string, string> = new Map([
  ["proposed", "proposed"],
  ["pending_approval", "waiting for approval"],
  ["approved", "approved"],
  ["staged", "scheduled"],
  ["executing", "running"],
  ["done", "done"],
  ["failed", "failed"],
  ["cancelled", "cancelled"],
  ["denied", "denied"],
  ["expired", "expired"],
]);
