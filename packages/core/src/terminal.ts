/* eslint-disable no-control-regex -- finding control characters is what this module is for */
/** Longest field the terminal prints by default, in characters. */
export const TERMINAL_FIELD_MAX = 200;

/** CSI: ESC [ (or the 8-bit 0x9B), parameters, intermediates, one final byte (cursor moves, SGR). */
const CSI = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g;
/** OSC, DCS, SOS, PM, APC (7- or 8-bit) up to their terminator: titles, hyperlinks, clipboard.
 * An 8-bit start inside one starts another, so that each character is read only once. */
const STRING =
  /(?:\u001b[\]PX^_]|[\u0090\u0098\u009d\u009e\u009f])[^\u0007\u001b\u009c\u0090\u0098\u009d\u009e\u009f]*(?:\u0007|\u001b\\|\u009c)/g;
/** Any other escape: ESC, intermediates, a final byte (ESC 7 / ESC 8 save and restore the cursor). */
const ESCAPE = /\u001b[ -/]*[0-~]/g;
/** What is left: C0, DEL, C1, and the bidi controls (overrides, embeddings, isolates, marks). */
const CONTROL = /[\p{Cc}\p{Bidi_Control}]/gu;

/**
 * Makes stored or attacker-influenced text safe to print in a terminal: escape sequences are
 * removed whole (cursor movement, erasing, hiding, titles), then every remaining control character
 * (C0, DEL, C1, so no newlines either) and bidi control, and the result is cut to `max` characters
 * with an ellipsis. Every CLI print of such data goes through it (`consent:enroll`,
 * `consent:passkeys`, and `consent:approve` when it comes): the terminal is the trusted display.
 */
export function forTerminal(text: string, max = TERMINAL_FIELD_MAX): string {
  const clean = text
    .replace(STRING, "")
    .replace(CSI, "")
    .replace(ESCAPE, "")
    .replace(CONTROL, "");
  const chars = Array.from(clean);
  return chars.length <= max
    ? clean
    : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}
