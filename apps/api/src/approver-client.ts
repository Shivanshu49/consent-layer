import { forTerminal, signServiceToken } from "@consent-layer/core";
import { z } from "zod";

/** The API said no: its HTTP status, and its message made safe to print. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly reason?: string,
  ) {
    super(message);
  }
}

/**
 * The approver key's holder talking to the API from the terminal (`pnpm consent:enroll`,
 * `pnpm consent:passkeys`, `pnpm consent:approve` and friends). Each call signs a fresh
 * one-minute approver token.
 */
export function approverClient(apiUrl: string, approverSecret: Buffer) {
  const base = apiUrl.replace(/\/+$/, "");
  return async (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${signServiceToken(approverSecret, "approver")}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch(() => {
      throw new Error(
        `Cannot reach the Consent Layer API at ${apiUrl}: is it running? (CONSENT_API_URL sets where)`,
      );
    });
    const reply: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const message = z.object({ message: z.string() }).safeParse(reply);
      const reason = message.success
        ? forTerminal(message.data.message, 500)
        : undefined;
      throw new ApiError(
        `${path} failed (${res.status})${reason ? `: ${reason}` : ""}`,
        res.status,
        reason,
      );
    }
    return reply;
  };
}
