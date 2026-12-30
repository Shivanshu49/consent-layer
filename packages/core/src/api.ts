/** Gateway <-> API wire format (P1.4). Both sides parse with these schemas. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { gatewayMessage } from "./policy-review.js";
import { heldParamsMessage } from "./phone.js";
import { ACTION_OUTCOMES, ACTION_STATUSES } from "./lifecycle.js";
import { ManifestSchema } from "./manifest.js";
import { LimitSchema, PolicySchema } from "./policy.js";
import { OwnManifestsShape, PolicySetSchema } from "./policy-set.js";
import { ProtectedPathsSchema } from "./protected-paths.js";
import { MyDomains } from "./summary.js";
import {
  type ToolDefinition,
  type ToolReviewContent,
  toolMessage,
  toolReviewMessage,
} from "./tool-review.js";

export const DECISION_KINDS = ["ALLOW", "DELAY", "ASK", "DENY"] as const;
export const PROVENANCES = [
  "user",
  "agent",
  "untrusted_content",
  "unknown",
] as const;

export const Ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, "a ULID");
const Name = z.string().min(1).max(200);
const Params = z.record(z.string(), z.unknown());
const Instant = z.iso.datetime({ offset: true });
const HookKey = z.string().regex(/^[0-9a-f]{64}$/);

/** One tools/call, as the gateway saw it, for the API to decide and record. */
export const ProposeRequestSchema = z.strictObject({
  id: Ulid,
  gateway_id: Ulid,
  /** Keyed fingerprint of a hook's session, working directory and exact tool call. */
  hook_key: HookKey.optional(),
  /**
   * A program that waits for this earlier action of its own asks how it stands. The answer is that
   * action, also after you denied it: a program that waits must not ask you the same again.
   */
  waiting_for: Ulid.optional(),
  agent: Name,
  server: Name,
  tool: Name,
  manifest: ManifestSchema,
  manifest_source: z.enum(["local", "embedded", "inferred"]),
  params: Params,
  provenance: z.enum(PROVENANCES),
  provenance_detail: z.string().max(1000).optional(),
  /** The gateway's config-file kill switch. The API ORs it with its own. */
  kill_switch: z.boolean(),
  // No policies or limits: the API decides with its own revision (P1.4b). A proposal that still
  // carries them is rejected (strict object).
  /**
   * The gateway's protected paths. The API checks them too, but in its container it cannot see your
   * links: there only the gateway's own check on your machine finds one (gateway localRefusal).
   */
  protected_paths: ProtectedPathsSchema,
  /**
   * The gateway's own rules want the user to look (a value its file deny policies cannot read):
   * the API holds the call for approval with this reason. It can only make a decision stricter.
   */
  hold_for_review: z.string().min(1).max(1000).optional(),
  /**
   * The definition the agent saw of this tool. The API holds the call if you never confirmed it.
   * A Claude Code hook has none: it does not see the definitions.
   */
  tool_hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** `my_domains` of the gateway's config. Only for the summary line, never for the decision. */
  my_domains: MyDomains.optional(),
  /** What the gateway's registry says about the server. Only words for the approval, no rule. */
  registry_warning: z
    .enum(["unlisted", "other_version", "maybe_revoked", "no_list"])
    .optional(),
  /** The user pressed Revert for this action, and this is its stored reverse call. */
  reverts: Ulid.optional(),
});
export type ProposeRequest = z.infer<typeof ProposeRequestSchema>;

export const ProposeResponseSchema = z.strictObject({
  id: Ulid,
  decision: z.enum(DECISION_KINDS),
  rule_id: z.string(),
  reason: z.string(),
  status: z.enum(ACTION_STATUSES),
  /** An identical call is already held: this is that action, not a new one. */
  duplicate: z.boolean(),
  /** The API's own kill switch, so the gateway can keep honouring it while offline. */
  kill_switch: z.boolean(),
  execute_at: Instant.nullable(),
  expires_at: Instant.nullable(),
  idempotency_key: z.string(),
});
export type ProposeResponse = z.infer<typeof ProposeResponseSchema>;

export const ClaimRequestSchema = z.strictObject({
  gateway_id: Ulid,
  /** A hook may claim only this call. A regular gateway poll never receives hook calls. */
  hook: z.strictObject({ id: Ulid, key: HookKey }).optional(),
  /** Upstream servers this gateway can execute on. */
  servers: z.array(Name).max(100),
  /** Long-poll: how long the API may hold the request open when nothing is ready. */
  wait_ms: z.int().min(0).max(30_000),
});
export type ClaimRequest = z.infer<typeof ClaimRequestSchema>;

export const ClaimedActionSchema = z.strictObject({
  id: Ulid,
  server: Name,
  tool: Name,
  params: Params,
  idempotency_key: z.string(),
  /** How it came due: approved by the approver, or its undo window ended. */
  via: z.enum(["approval", "undo_window"]),
});
export type ClaimedAction = z.infer<typeof ClaimedActionSchema>;

/** The user pressed Revert: the gateway that ran the action proposes its reverse call. */
export const AskedRevertSchema = z.strictObject({
  /** The action to reverse. */
  id: Ulid,
  agent: Name,
  server: Name,
  tool: Name,
  params: Params,
});
export type AskedRevert = z.infer<typeof AskedRevertSchema>;

/** How long the API waits for the result of an action that it handed out. */
export const DEFAULT_LEASE_MS = 600_000;
export const ClaimResponseSchema = z.strictObject({
  kill_switch: z.boolean(),
  actions: z.array(ClaimedActionSchema),
  reverts: z.array(AskedRevertSchema).optional(),
  /** Only if it is not the default (EXECUTION_LEASE_SEC): older gateways do not know this. */
  lease_ms: z.number().int().positive().optional(),
});
export type ClaimResponse = z.infer<typeof ClaimResponseSchema>;

export const ReportRequestSchema = z.strictObject({
  gateway_id: Ulid,
  status: z.enum(["done", "failed"]),
  error: z.string().max(300).optional(),
  /** The call of the same server that reverses this one (core undoCall). Only if it is done. */
  undo: z
    .strictObject({
      tool: Name,
      params: Params,
      /** undoHash() of the manifest's `undo` that made it. */
      rule: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .optional(),
});
export type ReportRequest = z.infer<typeof ReportRequestSchema>;

/**
 * Why the gateway withdraws a held proposal (`POST /actions/:id/withdraw`): its reply was lost,
 * it could not record it locally, or its own deny policies refuse it. No body means `lost_reply`.
 */
export const WITHDRAW_REASONS = [
  "lost_reply",
  "not_recorded",
  "local_deny",
] as const;
export type WithdrawReason = (typeof WITHDRAW_REASONS)[number];
export const WithdrawRequestSchema = z.strictObject({
  reason: z.enum(WITHDRAW_REASONS).default("lost_reply"),
});

/** An action the gateway decided on its own while the API was unreachable (redacted). */
export const OfflineActionSchema = z.strictObject({
  id: Ulid,
  agent: Name,
  server: Name,
  tool: Name,
  action: Name,
  risk: z.literal([0, 1, 2, 3]),
  provenance: z.enum(PROVENANCES),
  provenance_detail: z.string().max(1000).optional(),
  decision: z.enum(DECISION_KINDS),
  rule_id: z.string().max(200),
  reason: z.string().max(2000),
  status: z.enum(["done", "failed", "denied"]),
  params_preview: Params,
  created_at: Instant,
  finished_at: Instant,
  error: z.string().max(300).optional(),
});
export type OfflineAction = z.infer<typeof OfflineActionSchema>;

export const ReplayRequestSchema = z.strictObject({
  gateway_id: Ulid,
  actions: z.array(OfflineActionSchema).min(1).max(100),
});

export const KillSwitchRequestSchema = z.strictObject({ on: z.boolean() });
export const KillSwitchResponseSchema = z.strictObject({
  kill_switch: z.boolean(),
  /** Held actions moved to cancelled. */
  cancelled: z.int(),
  /** Actions whose undo window had ended but that no gateway had started yet. */
  failed: z.int(),
});
export type KillSwitchResponse = z.infer<typeof KillSwitchResponseSchema>;

/** What a gateway needs of `GET /kill-switch`. */
export const KillSwitchStateSchema = z.object({ kill_switch: z.boolean() });

/** `GET /actions/:id/status`: all that a gateway may read of its action, and so all that an agent sees. */
export const ActionOutcomeSchema = z.object({
  status: z.enum(ACTION_OUTCOMES),
});

/** What it says of any other id. A 404 with other words can be an API without this route. */
export const NO_SUCH_ACTION = "No such action of this gateway";

/** MCP `_meta` key carrying the idempotency key to upstream servers that support one. */
export const IDEMPOTENCY_META_KEY = "consent-layer/idempotency_key";

/** Gateway scope: the policies and limits in its consent.config.json, as a revision to confirm. */
export const RevisionUploadSchema = z.strictObject({
  gateway_id: Ulid,
  ...PolicySetSchema.shape,
});
export type RevisionUpload = z.infer<typeof RevisionUploadSchema>;

export const RevisionViewSchema = z.strictObject({
  id: Ulid,
  status: z.enum(["pending", "confirmed", "superseded"]),
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
  proposed_by: z.string(),
  created_at: Instant,
  confirmed_at: Instant.nullable(),
  ...PolicySetSchema.shape,
});
export type RevisionView = z.infer<typeof RevisionViewSchema>;

/** The rules in force (confirmed, tightened by the latest pending revision). */
export const EffectivePoliciesSchema = z.strictObject({
  // Pending tightenings may include a second policy or limit with the same id (both apply).
  policies: z.array(PolicySchema),
  limits: z.array(LimitSchema),
  confirmed_revision: Ulid.nullable(),
  /** One per gateway with an unconfirmed upload; every one of them tightens. */
  pending_revisions: z.array(Ulid),
  /** Only those that you confirmed. */
  ...OwnManifestsShape,
  /** trustKey() of each kind of call that you confirmed needs no question. */
  trusted: z.array(z.string().regex(/^[\w-]{43}$/)).default([]),
});
export type EffectivePolicies = z.infer<typeof EffectivePoliciesSchema>;

/** `GET /trust`: a kind of call that you can stop to ask about, or did. */
export const TrustViewSchema = z.strictObject({
  id: Ulid,
  agent: z.string(),
  server: z.string(),
  tool: z.string(),
  tool_hash: z.string(),
  targets: z.array(z.string()),
  parameters: z.array(z.string()),
  /** How often you approved one in TRUST_WINDOW_DAYS. */
  approvals: z.int(),
  approved_at: Instant,
  confirmed_at: Instant.nullable(),
  /** trustHash(): what a confirmation names. */
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type TrustView = z.infer<typeof TrustViewSchema>;

/** Approver scope: name exactly the content reviewed. */
export const ReviewedContentSchema = z.strictObject({
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
});
/** The same for a change of the rules: what it changes depends on the confirmed ones, so name them. */
export const ReviewedRulesSchema = z.strictObject({
  ...ReviewedContentSchema.shape,
  against: Ulid.nullable(),
});
export type ReviewedRules = z.infer<typeof ReviewedRulesSchema>;

/** The sha256 of held params as `GET /actions/:id/params` sends them; null if there are none. */
export function heldParamsHash(params: unknown): string | null {
  if (params === undefined) return null;
  try {
    return createHash("sha256").update(heldParamsMessage(params)).digest("hex");
  } catch {
    // Params canonical JSON cannot hold (a lone surrogate): no display could have named them.
    return null;
  }
}

/** Identifies one definition of a tool: anything the agent sees changes it. */
export const toolHash = (tool: ToolDefinition): string =>
  createHash("sha256").update(toolMessage(tool)).digest("hex");
/** What `consent:tools <id> confirm` and the phone confirm. */
export const toolReviewHash = (review: ToolReviewContent): string =>
  createHash("sha256").update(toolReviewMessage(review)).digest("hex");

export const ToolDefinitionSchema = z.looseObject({
  name: z.string().regex(/^[\x21-\x7e]{1,200}$/),
});
/** What the gateway offers of one server, and the API takes: so many tools, in so many bytes. */
export const MAX_TOOLS = 1000;
export const MAX_TOOLS_BYTES = 4_000_000;
/** A gateway's complete list of the tools that one server offers now. */
export const ToolUploadSchema = z.strictObject({
  gateway_id: Ulid,
  server: Name,
  tools: z
    .array(ToolDefinitionSchema)
    .max(MAX_TOOLS)
    .refine(
      (tools) => new Set(tools.map((t) => t.name)).size === tools.length,
      "tool names must be unique",
    ),
});
export type ToolUpload = z.infer<typeof ToolUploadSchema>;
export const ToolUploadResponseSchema = z.strictObject({
  /** The pending review, null if you know every definition. */
  review: Ulid.nullable(),
  /** Tools whose calls wait for you until you confirm that review. */
  held: z.array(z.string()),
});
export type ToolUploadResponse = z.infer<typeof ToolUploadResponseSchema>;

export const ToolReviewViewSchema = z.strictObject({
  id: Ulid,
  server: Name,
  proposed_by: Ulid,
  created_at: Instant,
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
  tools: z.array(
    z.strictObject({
      definition: ToolDefinitionSchema,
      previous: ToolDefinitionSchema.nullable(),
    }),
  ),
});
export type ToolReviewView = z.infer<typeof ToolReviewViewSchema>;

/** The fields shown by consent:gateways, before local time formatting. */
export function gatewayHash(
  gateway: Parameters<typeof gatewayMessage>[0],
): string {
  return createHash("sha256").update(gatewayMessage(gateway)).digest("hex");
}
