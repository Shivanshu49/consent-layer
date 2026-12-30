import {
  type ActionOutcome,
  ActionOutcomeSchema,
  type ApiReply,
  type ClaimRequest,
  type ClaimResponse,
  ClaimResponseSchema,
  type EffectivePolicies,
  EffectivePoliciesSchema,
  type KillSwitchResponse,
  KillSwitchResponseSchema,
  KillSwitchStateSchema,
  type OfflineAction,
  type ProposeRequest,
  type ProposeResponse,
  ProposeResponseSchema,
  type ReportRequest,
  type RevisionUpload,
  type RevisionView,
  type ToolUpload,
  type ToolUploadResponse,
  type WithdrawReason,
  RevisionViewSchema,
  ToolUploadResponseSchema,
  fetchProven,
  signServiceToken,
} from "@consent-layer/core";
import type { z } from "zod";

/** Network error, timeout, 5xx or a reply that does not parse: treat the API as down. */
export class ApiUnreachableError extends Error {
  override name = "ApiUnreachableError";
}

/** The API answered and said no (4xx): a bad request, a bad token or a refused transition. */
export class ApiRejectedError extends Error {
  override name = "ApiRejectedError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** What the gateway needs from the Consent Layer API (apps/api). */
export interface ConsentApi {
  propose(req: ProposeRequest): Promise<ProposeResponse>;
  claim(req: ClaimRequest, signal?: AbortSignal): Promise<ClaimResponse>;
  report(id: string, req: ReportRequest): Promise<void>;
  /** Cancels a held proposal this gateway will not run (gateway scope); default: reply lost. */
  withdraw(id: string, reason?: WithdrawReason): Promise<void>;
  /** How an action that this gateway proposed stands, in one word. */
  actionStatus(id: string, gatewayId: string): Promise<ActionOutcome>;
  cancelHeld(): Promise<KillSwitchResponse>;
  /** The API's own switch, now. */
  killSwitch(): Promise<boolean>;
  replay(gatewayId: string, actions: OfflineAction[]): Promise<void>;
  /** The config file's policies and limits, as a revision for the approver to confirm. */
  uploadRevision(req: RevisionUpload): Promise<RevisionView>;
  /** Every tool that one server offers now. The answer: which ones wait for the user's review. */
  uploadTools(req: ToolUpload): Promise<ToolUploadResponse>;
  /** The rules in force (confirmed, tightened by the latest pending revision). */
  effectivePolicies(): Promise<EffectivePolicies>;
  /** True if the API (and its database) answer. Never throws. */
  health(): Promise<boolean>;
}

export interface HttpApiOptions {
  url: string;
  /** CONSENT_SERVICE_SECRET, shared with the API: gateway-scope tokens only. */
  secret: Buffer;
  /** Per request, except long-polls, which get their wait plus this. */
  timeoutMs?: number;
}

const messageOf = (body: unknown) =>
  body && typeof body === "object" && "message" in body
    ? String(body.message).slice(0, 200)
    : "";

/** Talks to the API over HTTP with a fresh short-lived HMAC token on every request. */
export function httpConsentApi({
  url,
  secret,
  timeoutMs = 5000,
}: HttpApiOptions): ConsentApi {
  const base = url.replace(/\/+$/, "");

  async function call<T>(
    method: "GET" | "POST",
    path: string,
    {
      body,
      schema,
      timeout = timeoutMs,
      signal,
    }: {
      body?: unknown;
      schema?: z.ZodType<T>;
      timeout?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    let res: ApiReply;
    try {
      res = await fetchProven(secret, `${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${signServiceToken(secret, "gateway")}`,
        },
        body,
        signal: AbortSignal.any([
          AbortSignal.timeout(timeout),
          ...(signal ? [signal] : []),
        ]),
      });
    } catch (err) {
      throw new ApiUnreachableError(
        `${method} ${path}: ${err instanceof Error ? err.message : String(err)}`.slice(
          0,
          300,
        ),
      );
    }
    const { json } = res;
    if (res.status >= 500)
      throw new ApiUnreachableError(`${method} ${path}: HTTP ${res.status}`);
    if (!res.ok)
      throw new ApiRejectedError(
        res.status,
        `${method} ${path}: HTTP ${res.status} ${messageOf(json)}`.trim(),
      );
    if (!schema) return undefined as T;
    const parsed = schema.safeParse(json);
    // An answer we cannot read is no answer: fail closed.
    if (!parsed.success)
      throw new ApiUnreachableError(`${method} ${path}: unexpected response`);
    return parsed.data;
  }

  return {
    propose: (req) =>
      call("POST", "/actions", { body: req, schema: ProposeResponseSchema }),
    claim: (req, signal) =>
      call("POST", "/executions/claim", {
        body: req,
        schema: ClaimResponseSchema,
        timeout: req.wait_ms + timeoutMs,
        ...(signal ? { signal } : {}),
      }),
    report: (id, req) => call("POST", `/actions/${id}/result`, { body: req }),
    withdraw: (id, reason) =>
      call("POST", `/actions/${id}/withdraw`, {
        ...(reason ? { body: { reason } } : {}),
      }),
    actionStatus: async (id, gatewayId) =>
      (
        await call("GET", `/actions/${id}/status?gateway_id=${gatewayId}`, {
          schema: ActionOutcomeSchema,
        })
      ).status,
    killSwitch: async () =>
      (await call("GET", "/kill-switch", { schema: KillSwitchStateSchema }))
        .kill_switch,
    cancelHeld: () =>
      call("POST", "/actions/cancel-held", {
        schema: KillSwitchResponseSchema,
      }),
    replay: (gatewayId, actions) =>
      call("POST", "/actions/replay", {
        body: { gateway_id: gatewayId, actions },
      }),
    uploadRevision: (req) =>
      call("POST", "/policies/revisions", {
        body: req,
        schema: RevisionViewSchema,
      }),
    uploadTools: (req) =>
      call("POST", "/tools/definitions", {
        body: req,
        schema: ToolUploadResponseSchema,
        // It scans every definition.
        timeout: 30_000,
      }),
    effectivePolicies: () =>
      call("GET", "/policies/effective", { schema: EffectivePoliciesSchema }),
    health: async () => {
      try {
        const res = await fetchProven(secret, `${base}/health`, {
          method: "GET",
          signal: AbortSignal.timeout(timeoutMs),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}
