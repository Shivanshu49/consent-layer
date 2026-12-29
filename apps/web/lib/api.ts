import { forTerminal } from "@consent-layer/core/terminal";
import * as z from "zod/mini";

// Zod's first parse probes for eval with `new Function("")`: the page's CSP blocks it and reports
// a violation even though Zod catches the error. Every client module reaches Zod through here.
// Zod Mini, not classic Zod, in the browser: the same checks, a fraction of the bytes.
z.config({ jitless: true });

// U+2028 and U+2029 are built with fromCharCode: written raw inside a regex literal, they end it.
const LINE_BREAK = new RegExp(
  `\\r\\n|[\\r\\n${String.fromCharCode(0x2028, 0x2029)}]`,
  "g",
);

/**
 * Text from the API made safe to show: line breaks as ⏎, then core's forTerminal (escape
 * sequences, control characters and bidi controls removed, cut to `max` with an ellipsis). React
 * renders it as a text node; it never becomes HTML or an attribute.
 */
export const plain = (text: string, max: number): string =>
  forTerminal(text.replace(LINE_BREAK, " ⏎ ").replace(/\t/g, " "), max);

/** A call that did not give a usable 2xx. `reason` says what happened and what to do next. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    readonly code?: string,
  ) {
    super(reason);
    this.name = "ApiError";
  }
}

export const SessionSchema = z.nullable(
  z.object({ user: z.object({ id: z.string() }) }),
);

/** GET /kill-switch. */
export const KillSwitchStatusSchema = z.strictObject({
  kill_switch: z.boolean(),
  phone_required: z.optional(z.boolean()),
});
/** POST /kill-switch: a copy of core's KillSwitchResponseSchema (core's api.ts needs Node). */
export const KillSwitchResultSchema = z.strictObject({
  kill_switch: z.boolean(),
  cancelled: z.int(),
  failed: z.int(),
});

export const FORWARDER_MISMATCH =
  "The app and the API have different versions, or different forwarder keys. Update both, and restart them.";
const UNREACHABLE =
  "Couldn't reach Consent Layer. Check that the API is running, then try again.";
const unreadable = () =>
  `Consent Layer sent a reply this page can't read. ${reload()} and try again.`;
const TIMEOUT_MS = 10_000;
const MAX_REASON = 300;

// Nest's and HTTP's own words for a status: they say what happened, never what to do.
const BARE = new Set(["unauthorized", "forbidden", "bad request", "not found", "too many requests", "internal server error", "service unavailable"]); // prettier-ignore

function generic(status: number): string {
  if (status === 401) return "Your session ended. Sign in again.";
  if (status === 429)
    return "Too many attempts. Wait a minute, then try again.";
  if (status >= 500)
    return "Consent Layer couldn't finish this. Try again; if it keeps happening, check the API's log.";
  return `Consent Layer refused this request (HTTP ${status}). ${reload()} and try again.`;
}

/**
 * Where the approvals app is. A browser's page is on it already. The mobile app sets it to the
 * address that it is paired with, and sends that as the `Origin`, as a browser does by itself.
 */
export const server: { origin: () => string } = { origin: () => "" };
const reload = () =>
  server.origin() ? "Close the app, open it again," : "Reload the page";

const lost = (err: unknown, timeoutMs: number) =>
  new ApiError(
    0,
    err instanceof DOMException && err.name === "TimeoutError"
      ? `Consent Layer didn't answer within ${timeoutMs / 1000} seconds. Try again.`
      : UNREACHABLE,
  );

/**
 * A call to the API through the app (`/api<path>`). Resolves only with a 2xx reply that passes
 * `schema`; anything else (unreachable, a timeout (10 s unless `timeoutMs` says otherwise), an error status, a reply that does not
 * parse) throws ApiError. Never optimistic: show a new state only once this resolves.
 */
export async function api<T>(
  method: "GET" | "POST",
  path: string,
  schema: z.ZodMiniType<T>,
  body?: unknown,
  {
    timeoutMs = TIMEOUT_MS,
    headers = {},
  }: { timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<T> {
  let text: string;
  let res: Response;
  const origin = server.origin();
  try {
    res = await fetch(`${origin}/api${path}`, {
      method,
      cache: "no-store",
      headers: {
        accept: "application/json",
        ...(origin ? { origin } : {}),
        ...(method === "GET"
          ? {}
          : { "content-type": "application/json", "x-consent-csrf": "1" }),
        ...headers,
      },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    throw lost(err, timeoutMs);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  if (!res.ok) {
    const fields = (data ?? {}) as { message?: unknown; code?: unknown };
    const message =
      typeof fields.message === "string" ? fields.message : undefined;
    const code = typeof fields.code === "string" ? fields.code : undefined;
    if (res.status === 401 && message === "Invalid forwarder token")
      throw new ApiError(401, FORWARDER_MISMATCH, "FORWARDER_MISMATCH");
    if (message && !BARE.has(message.toLowerCase()))
      throw new ApiError(res.status, plain(message, MAX_REASON), code);
    // Not JSON at all: Next's own reply when the API is down (500 Internal Server Error).
    throw new ApiError(
      res.status,
      data === undefined && res.status >= 500
        ? UNREACHABLE
        : generic(res.status),
      code,
    );
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new ApiError(res.status, unreadable());
  return parsed.data;
}

/** What went wrong, for a page's alert: the API's reason, or what to do when there is none. */
export const reasonOf = (err: unknown) =>
  err instanceof ApiError ? err.reason : `${reload()} and try again.`;
