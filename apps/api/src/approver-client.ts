import { forTerminal, signServiceToken } from "@consent-layer/core";
import { z } from "zod";

/**
 * The approver key's holder talking to the API from the terminal (`pnpm consent:enroll`,
 * `pnpm consent:passkeys`). Each call signs a fresh one-minute approver token.
 */
export function approverClient(apiUrl: string, approverSecret: Buffer) {
  const base = apiUrl.replace(/\/+$/, "");
  return async (method: "GET" | "POST", path: string): Promise<unknown> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${signServiceToken(approverSecret, "approver")}`,
      },
    }).catch(() => {
      throw new Error(
        `Cannot reach the Consent Layer API at ${apiUrl}: is it running? (CONSENT_API_URL sets where)`,
      );
    });
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const message = z.object({ message: z.string() }).safeParse(body);
      throw new Error(
        `${path} failed (${res.status})${message.success ? `: ${forTerminal(message.data.message, 500)}` : ""}`,
      );
    }
    return body;
  };
}
