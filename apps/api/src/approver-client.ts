import {
  forTerminal,
  requestBinding,
  signServiceToken,
} from "@consent-layer/core";
import { z } from "zod";

/** The API said no: its HTTP status, and its message made safe to print. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly reason?: string,
    /** The API's whole reply (JSON), for fields beyond the message. Never printed as it is. */
    readonly reply?: unknown,
  ) {
    super(message);
  }
}

/**
 * The approver key's holder talking to the API from the terminal (`pnpm consent:enroll`,
 * `pnpm consent:passkeys`, `pnpm consent:approve` and friends). Each call signs a fresh
 * one-minute approver token bound to that one request (method, path with query, body): a token
 * that leaks can do nothing else. `apiUrl` comes from the environment only (cliEnv).
 */
export function approverClient(
  apiUrl: string,
  approverSecret: Buffer,
  { timeoutMs = 30_000 }: { timeoutMs?: number } = {},
) {
  const base = apiUrl.replace(/\/+$/, "");
  return async (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const signal = AbortSignal.timeout(timeoutMs);
    // A POST that timed out may have reached the API: never say it changed nothing.
    const noAnswer = () =>
      new Error(
        `No answer from the Consent Layer API within ${timeoutMs / 1000} s (${path})${method === "POST" ? ": it may still have gone through, check its status" : ""}.`,
      );
    const unreachable = () =>
      new Error(
        `Cannot reach the Consent Layer API at ${apiUrl}: is it running? (CONSENT_API_URL sets where)`,
      );
    const url = new URL(`${base}${path}`);
    const token = signServiceToken(
      approverSecret,
      "approver",
      Date.now(),
      requestBinding(method, url.pathname + url.search, body),
    );
    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    }).catch(() => {
      throw signal.aborted ? noAnswer() : unreachable();
    });
    const reply: unknown = await res.json().catch(() => {
      if (signal.aborted) throw noAnswer();
      return null;
    });
    if (!res.ok) {
      const message = z.object({ message: z.string() }).safeParse(reply);
      const reason = message.success
        ? forTerminal(message.data.message, 500)
        : undefined;
      throw new ApiError(
        `${path} failed (${res.status})${reason ? `: ${reason}` : ""}`,
        res.status,
        reason,
        reply,
      );
    }
    return reply;
  };
}
