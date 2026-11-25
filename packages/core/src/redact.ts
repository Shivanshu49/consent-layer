import type { Manifest } from "./manifest.js";

export const REDACTED = "[redacted]";
const MAX_STRING = 200;
const MAX_ITEMS = 20;
const MAX_DEPTH = 3;

const SECRET_TOKENS = /^(key|keys|auth|pin|otp|jwt|pwd|bearer|session|sid)$/;
const SECRET_PARTS =
  /token|passw|secret|apikey|authoriz|cookie|credential|privatekey/;

/** True for parameter names that look like credentials (spec section 8). Over-matching is fine. */
export function looksSecret(name: string): boolean {
  const tokens = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return (
    tokens.some((token) => SECRET_TOKENS.test(token)) ||
    SECRET_PARTS.test(tokens.join(""))
  );
}

function clip(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ITEMS)
      .map((item) => clip(item, depth + 1));
    const hidden = value.length - MAX_ITEMS;
    return hidden > 0 ? [...items, `…(+${hidden} more)`] : items;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      looksSecret(key) ? REDACTED : clip(item, depth + 1),
    ]),
  );
}

/**
 * Copy of tool-call params safe to log or show: only names in the manifest's params_preview keep
 * their value (clipped), credential-like names never do, and everything else is "[redacted]".
 */
export function redactParams(
  params: unknown,
  manifest?: Pick<Manifest, "params_preview">,
): Record<string, unknown> {
  if (params === undefined) return {};
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    return { "(params)": REDACTED };
  }
  const shown = new Set(manifest?.params_preview ?? []);
  return Object.fromEntries(
    Object.entries(params).map(([name, value]) => [
      name,
      shown.has(name) && !looksSecret(name) ? clip(value, 0) : REDACTED,
    ]),
  );
}
