/** Gateway <-> API wire format (P1.4). Both sides parse with these schemas. */
import { z } from "zod";
import { ACTION_STATUSES } from "./lifecycle.js";
import { ManifestSchema } from "./manifest.js";
import { LimitSchema, PolicySchema } from "./policy.js";
import { ProtectedPathsSchema } from "./protected-paths.js";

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

/** One tools/call, as the gateway saw it, for the API to decide and record. */
export const ProposeRequestSchema = z.strictObject({
  id: Ulid,
  gateway_id: Ulid,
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
  policies: z.array(PolicySchema).max(1000),
  limits: z.array(LimitSchema).max(1000),
  /** Checked where the files are: the API runs on the gateway's machine (loopback). */
  protected_paths: ProtectedPathsSchema,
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

export const ClaimResponseSchema = z.strictObject({
  kill_switch: z.boolean(),
  actions: z.array(ClaimedActionSchema),
});
export type ClaimResponse = z.infer<typeof ClaimResponseSchema>;

export const ReportRequestSchema = z.strictObject({
  gateway_id: Ulid,
  status: z.enum(["done", "failed"]),
  error: z.string().max(300).optional(),
});
export type ReportRequest = z.infer<typeof ReportRequestSchema>;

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

/** MCP `_meta` key carrying the idempotency key to upstream servers that support one. */
export const IDEMPOTENCY_META_KEY = "consent-layer/idempotency_key";
