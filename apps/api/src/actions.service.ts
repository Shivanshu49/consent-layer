import { EventEmitter, once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type ApprovalsShown,
  ACTION_STATUSES,
  type ActionOutcome,
  type ActionStatus,
  type AskedRevert,
  type ClaimRequest,
  type ClaimResponse,
  type ClaimedAction,
  type CountedAction,
  DEFAULT_UNDO_WINDOW_SEC,
  type Decision,
  type DecisionKind,
  type KillSwitchResponse,
  type Limit,
  type Manifest,
  type OfflineAction,
  type OwnManifests,
  type ProposeRequest,
  type ProposeResponse,
  type ReportRequest,
  type WithdrawReason,
  REGISTRY_WARNINGS,
  WINDOW_MS,
  NO_SUCH_ACTION,
  actionOutcome,
  assertTransition,
  canTransition,
  canonicalJson,
  checksFor,
  consentCommand,
  DEFAULT_LEASE_MS,
  decide,
  withGatewayHold,
  isTerminal,
  heldParamsHash,
  isWide,
  maskCredentials,
  TOO_LARGE,
  omittedValues,
  secretsFilesIn,
  recipientsOf,
  sendsDraft,
  CONTENT_KEY,
  derivedKey,
  manifestOf,
  undoHash,
  redactParams,
  storable,
  settleManifest,
  statusesThatCanBecome,
  summarize,
  toolAction,
} from "@consent-layer/core";
import { BadRequestException, Logger } from "@nestjs/common";
import {
  type SQL,
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  notInArray,
  notLike,
  or,
  sql,
} from "drizzle-orm";
import { type PgColumn, alias } from "drizzle-orm/pg-core";
import {
  type Actor,
  type AuditEntry,
  type AuditLog,
  RefusalTally,
} from "./audit.js";
import { dedupeKey, openParams, recipientKeys, sealParams } from "./crypto.js";
import {
  type ActionRow,
  type Db,
  OWNER_ID,
  type UndoRow,
  actions,
  gateways,
  settings,
  undoCalls,
} from "./db.js";
import { phoneRequired, requireTrustedDisplay } from "./enrollments.js";
import { agree, erasePeople, votesFor } from "./team.service.js";
import type { ApiEnv } from "./env.js";
import type { Via } from "./step-up.js";
import type { ToolsService } from "./tools.service.js";
import {
  PROPOSE_LOCK,
  type TrustRow,
  type TrustService,
} from "./trust.service.js";

import {
  ConflictError,
  NotFoundError,
  TooManyRequestsError,
} from "./errors.js";
import type {
  PoliciesService,
  ProposalRateLimiter,
} from "./policies.service.js";

export { ConflictError, NotFoundError, TooManyRequestsError };

/** BullMQ timers. Never awaited on the request path: the sweep catches anything they miss. */
export interface Timers {
  fire(id: string, at: Date): Promise<unknown>;
  expire(id: string, at: Date): Promise<unknown>;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type ActionUpdate = Partial<typeof actions.$inferInsert>;

const STATUS_FOR: Record<DecisionKind, ActionStatus> = {
  ALLOW: "executing",
  DELAY: "staged",
  ASK: "pending_approval",
  DENY: "denied",
};
const HELD: ActionStatus[] = ["staged", "pending_approval"];
/** Above this, the summary line only counts recipients: it does not say who is new. */
const MAX_KNOWN_RECIPIENTS = 100;
const awaitingHook = (row: ActionRow) =>
  !row.gatewayId && row.dedupeKey?.startsWith("hook:");
/** GET /agents lists at most this many. */
const MAX_AGENTS = 200;

/** Actions in these states no longer count towards limits. */
const RELEASED: ActionStatus[] = ["denied", "cancelled", "expired"];
const TERMINAL = ACTION_STATUSES.filter(isTerminal);
/** Instead of the reason of an action whose details you erased. */
const ERASED = "You erased the details of this action.";
/** Rows for each statement: one statement for all of them could take longer than it may. */
const ERASE_BATCH = 5000;
const LONGEST_WINDOW_MS = Math.max(...Object.values(WINDOW_MS));
const CLAIM_BATCH = 10;
/** How long the gateway has to propose a revert that you asked for. Then you can ask again. */
const REVERT_WAIT_MS = 120_000;
/** How long you can reverse an action. */
const UNDO_KEPT_MS = 30 * 86_400_000;
const undoAad = (actionId: string) => `${actionId}:undo`;
/** The action that reverses another one. */
const reverting = alias(actions, "reverting");
const SWEEP_BATCH = 100;

const iso = (date: Date | null) => date?.toISOString() ?? null;
const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 200);

/** Sum limits need earlier amounts; nothing else of the params is kept in clear. */
function limitParams(
  limits: readonly Limit[],
  params: Record<string, unknown>,
): Record<string, unknown> {
  const names = new Set(limits.flatMap((l) => ("sum" in l ? [l.sum] : [])));
  return Object.fromEntries(
    [...names]
      .filter((name) => Object.hasOwn(params, name))
      .map((name) => {
        const value = params[name];
        const keep =
          typeof value === "number" ||
          (typeof value === "string" && value.length <= 100);
        // An unreadable amount stays unreadable (null), so later totals ask for review.
        return [name, keep ? value : null];
      }),
  );
}

/** An action's identity in audit payloads: never params, only the redacted preview. */
const actionRef = (row: ActionRow) => ({
  server: row.server,
  tool: row.tool,
  action: row.action,
});

function transition(
  row: ActionRow,
  from: ActionStatus | null | undefined,
  actor: Actor,
  via?: Via,
): AuditEntry {
  return {
    event_type: `action.${row.status}`,
    actor,
    action_id: row.id,
    agent: row.agent,
    payload: {
      ...actionRef(row),
      ...(from ? { from } : {}),
      to: row.status,
      ...(row.statusReason ? { status_reason: row.statusReason } : {}),
      ...via,
      ...(row.gatewayId ? { gateway_id: row.gatewayId } : {}),
    },
    ...(row.error ? { details: { error: row.error } } : {}),
  };
}

function proposedEntry(
  row: ActionRow,
  source: "live" | "offline_replay" = "live",
): AuditEntry {
  return {
    event_type: "action.proposed",
    actor: "agent",
    action_id: row.id,
    agent: row.agent,
    source,
    occurred_at: row.createdAt,
    payload: {
      ...actionRef(row),
      risk: row.risk,
      provenance: row.provenance,
      decision: row.decision,
      rule_id: row.ruleId,
      status: row.status,
      ...(row.proposedBy ? { gateway_id: row.proposedBy } : {}),
      ...(row.reverts ? { reverts: row.reverts } : {}),
    },
    details: {
      ...(row.provenanceDetail
        ? { provenance_detail: row.provenanceDetail }
        : {}),
      reason: row.reason,
      params_preview: row.paramsPreview,
    },
  };
}

type Undo = NonNullable<Manifest["undo"]>;
const undoOf = (row: ActionRow, own: OwnManifests): Undo | undefined =>
  manifestOf({ server: row.server, name: row.tool }, own).manifest.undo;
/** False once you corrected the manifest: the call that it made before does not count any more. */
const sameRule = (undo: UndoRow, rule: Undo | undefined) =>
  rule !== undefined && undo.rule === undoHash(rule);

/** A revert that a gateway proposes, and who pressed the button as far as we can prove it. */
interface Reversal {
  row: ActionRow;
  provenance: "user" | "unknown";
  /** What you have to know before you approve it. */
  detail?: string;
}
/**
 * An agent can drive a signed-in browser, and a tool server writes its own answer. So the displays
 * say where the press and each value came from.
 */
function reversal(row: ActionRow, byYou: boolean, undo: Undo): Reversal {
  const answered = Object.entries(undo.params)
    .filter(([, from]) => "result" in from)
    .map(([name]) => name);
  const detail = [
    ...(byYou
      ? []
      : [
          "Revert was pressed in a signed-in browser. An agent that controls this browser can press it too.",
        ]),
    ...(answered.length > 0
      ? [
          `The tool server's answer gave ${answered.join(", ")}: make sure that it names the right thing.`,
        ]
      : []),
  ].join(" ");
  return {
    row,
    provenance: byYou ? "user" : "unknown",
    ...(detail ? { detail } : {}),
  };
}

/** A revert always asks, whatever a policy says: a browser can request one. A DENY stands. */
function asRevert(decision: Decision, { row, provenance }: Reversal): Decision {
  const asked =
    provenance === "user"
      ? `You asked to reverse ${row.action} (action ${row.id}).`
      : `Revert was pressed for ${row.action} (action ${row.id}).`;
  return decision.decision === "ASK"
    ? { ...decision, reason: `${asked} ${decision.reason}` }
    : withGatewayHold(decision, asked, "revert");
}

/** How far the revert of a finished action is. Only the list and `GET /actions/:id` have it. */
export interface RevertView {
  /**
   * asked: the gateway did not propose it yet. unanswered: nor will it, ask again. proposed: see
   * the action `id`.
   */
  state: "ready" | "asked" | "unanswered" | "proposed";
  /** The newest action that reverses it, also one that you denied or that failed. */
  id: string | null;
  status: ActionStatus | null;
}

/** What callers may see of an action: never params or ciphertext. */
export function view(
  row: ActionRow,
  revert?: RevertView | null,
  approvals?: ApprovalsShown,
) {
  return {
    id: row.id,
    ...(awaitingHook(row) ? { hook: true } : {}),
    agent: row.agent,
    server: row.server,
    tool: row.tool,
    action: row.action,
    risk: row.risk,
    provenance: row.provenance,
    provenance_detail: row.provenanceDetail,
    decision: row.decision,
    rule_id: row.ruleId,
    reason: row.reason,
    status: row.status,
    status_reason: row.statusReason,
    summary: row.summary,
    params_preview: row.paramsPreview,
    error: row.error,
    created_at: iso(row.createdAt),
    execute_at: iso(row.executeAt),
    expires_at: iso(row.expiresAt),
    approved_at: iso(row.approvedAt),
    finished_at: iso(row.finishedAt),
    ...(row.reverts ? { reverts: row.reverts } : {}),
    ...(revert ? { revert } : {}),
    ...(approvals ? { approvals } : {}),
  };
}
export type ActionView = ReturnType<typeof view>;
/** Without the summary: it says which addresses you know, and an agent could ask the gateway. */
function gatewayView(row: ActionRow): Omit<ActionView, "summary"> {
  const shown: Partial<ActionView> = view(row);
  delete shown.summary;
  return shown as ActionView;
}

const WITHDRAWN: Record<WithdrawReason, string> = {
  lost_reply:
    "withdrawn by the gateway: its reply was lost and the agent was told it did not run",
  not_recorded:
    "withdrawn by the gateway: it could not record the action locally and the agent was told it did not run",
  local_deny:
    "withdrawn by the gateway: its own deny policies refuse it and the agent was told it did not run",
};

/**
 * The action lifecycle (PLAN.md section 4). Every status change goes through `move`, inside a
 * transaction holding the action's row lock; kill switch, approve, fire, claim and propose also
 * take the settings row (shared; the kill switch takes it exclusively), so none of them can race.
 */
export class ActionsService {
  private readonly ready = new EventEmitter().setMaxListeners(0);
  /** Rate-limited proposals, recorded as one summary per gateway per minute (by the sweep). */
  private readonly refusals = new RefusalTally();
  private readonly closing = new AbortController();
  private readonly logger = new Logger("Actions");

  constructor(
    private readonly db: Db,
    private readonly env: ApiEnv,
    private readonly timers: Timers,
    private readonly policies: PoliciesService,
    private readonly tools: ToolsService,
    private readonly trust: TrustService,
    private readonly limiter: ProposalRateLimiter,
    private readonly audit: AuditLog,
    private readonly now: () => number = Date.now,
    /** After a waiting list change commits. The deciding phone refreshes locally. */
    private readonly notify: (exceptPasskeyId?: string) => void = () =>
      undefined,
  ) {}

  close(): void {
    this.closing.abort();
  }

  /** On shutdown: records the refusals of the minute still open. */
  async flushRefusals(): Promise<void> {
    await this.audit.appendNow(this.refusals.drain(this.now(), true));
  }

  // --- the one place statuses change ---------------------------------------------------------

  private terminalFields(to: ActionStatus, at: Date): ActionUpdate {
    // Encrypted params are deleted the moment an action can no longer run.
    return isTerminal(to)
      ? {
          paramsCiphertext: null,
          paramsNonce: null,
          keyVersion: null,
          dedupeKey: null,
          leaseExpiresAt: null,
          finishedAt: at,
        }
      : {};
  }

  private async move(
    tx: Tx,
    row: Pick<ActionRow, "id" | "status">,
    to: ActionStatus,
    set: ActionUpdate = {},
    actor: Actor = "system",
    via?: Via,
  ): Promise<ActionRow> {
    assertTransition(row.status, to);
    const at = new Date(this.now());
    const [updated] = await tx
      .update(actions)
      .set({
        ...set,
        status: to,
        updatedAt: at,
        ...this.terminalFields(to, at),
      })
      .where(and(eq(actions.id, row.id), eq(actions.status, row.status)))
      .returning();
    if (!updated) throw new ConflictError(`Action ${row.id} changed meanwhile`);
    this.logStatus(updated);
    await this.audit.append(tx, [transition(updated, row.status, actor, via)]);
    return updated;
  }

  /** With the gateway's lines and the request line, all there is about one action, by its id. */
  private logStatus(row: ActionRow): void {
    this.logger.log({
      event: "action_status",
      id: row.id,
      status: row.status,
      ...(row.statusReason ? { reason: row.statusReason.slice(0, 200) } : {}),
    });
  }

  /** Bulk form of `move` for the kill switch, checked against the same transition table. */
  private async moveAll(
    tx: Tx,
    from: ActionStatus[],
    to: ActionStatus,
    where: SQL | undefined,
    set: ActionUpdate,
    actor: Actor,
    via?: Via,
  ): Promise<ActionRow[]> {
    for (const status of from) assertTransition(status, to);
    const at = new Date(this.now());
    const moved = await tx
      .update(actions)
      .set({
        ...set,
        status: to,
        updatedAt: at,
        ...this.terminalFields(to, at),
      })
      .where(and(inArray(actions.status, from), where))
      .returning();
    moved.forEach((row) => this.logStatus(row));
    // A bulk move has no single "from": each row's comes from the transition table's sources.
    await this.audit.append(
      tx,
      moved.map((row) =>
        transition(row, from.length === 1 ? from[0] : null, actor, via),
      ),
    );
    return moved;
  }

  private async killSwitch(tx: Tx, lock: "share" | "update"): Promise<boolean> {
    const [row] = await tx
      .select({ on: settings.killSwitch })
      .from(settings)
      .where(eq(settings.id, 1))
      .for(lock);
    return row?.on ?? true; // no settings row: a broken install, fail closed
  }

  private async lock(tx: Tx, id: string): Promise<ActionRow> {
    const [row] = await tx
      .select()
      .from(actions)
      .where(eq(actions.id, id))
      .for("update");
    if (!row) throw new NotFoundError(`No action ${id}`);
    return row;
  }

  // --- proposals --------------------------------------------------------------------------------

  /**
   * Actions counting towards limits: those of every confirmed gateway when the proposer is
   * confirmed (the user's shared budget), otherwise only the proposer's own.
   */
  private async history(
    tx: Tx,
    now: number,
    gatewayId: string,
    confirmed: boolean,
  ): Promise<CountedAction[]> {
    const rows = await tx
      .select({
        id: actions.id,
        server: actions.server,
        tool: actions.tool,
        action: actions.action,
        createdAt: actions.createdAt,
        limitParams: actions.limitParams,
      })
      .from(actions)
      .where(
        and(
          gt(actions.createdAt, new Date(now - LONGEST_WINDOW_MS)),
          notInArray(actions.status, RELEASED),
          confirmed
            ? sql`${actions.proposedBy} in ${this.policies.confirmedGatewayIds}`
            : eq(actions.proposedBy, gatewayId),
        ),
      );
    return rows.map((r) => ({
      id: r.id,
      action: r.action,
      own_name: toolAction(r.server, r.tool),
      at: r.createdAt.getTime(),
      params: r.limitParams,
    }));
  }

  /**
   * Decides one tools/call with the API's own rules (core decide, limits counted from Postgres)
   * and records it. Rate-limited per gateway; unconfirmed gateways tightly.
   */
  async propose(
    req: ProposeRequest,
    /** An older gateway does not know learned trust: it would refuse what that let through. */
    older = false,
  ): Promise<ProposeResponse> {
    const confirmedGateway = await this.policies.isConfirmedGateway(
      req.gateway_id,
    );
    if (!(await this.limiter.take(req.gateway_id, confirmedGateway))) {
      this.refusals.record(req.gateway_id, confirmedGateway, this.now());
      this.logger.warn(
        `Proposal refused: gateway ${req.gateway_id} (${confirmedGateway ? "confirmed" : "unconfirmed"}) is over its rate limit`,
      );
      throw new TooManyRequestsError(
        "Too many proposals from this gateway; try again in a minute",
      );
    }
    let callHash: string;
    try {
      callHash = dedupeKey(this.env.dataKey, req.server, req.tool, req.params);
    } catch {
      // Not 503: the gateway would take the API for unreachable.
      throw new BadRequestException(
        "A parameter has half of a character, or is nested too deeply",
      );
    }
    // The gateway's manifest, and one that waits for you, count only where they are stricter than
    // what you confirmed. Pending first: one that you confirm in between counts twice then.
    const pending = await this.policies.pendingManifests();
    const definition =
      req.tool_hash &&
      (await this.tools.definition(req.server, req.tool, req.tool_hash));
    const own = await this.policies.confirmedManifests();
    const { manifest, unconfirmed, ...named } = settleManifest(
      { server: req.server, name: req.tool, ...(definition || {}) },
      req.manifest,
      own,
      req.params,
      pending,
    );
    // Rules 1b and 1c run in a worker under a time budget; worked out here, before the
    // transaction, so the global lock is never held while they run.
    const checks = await checksFor(
      { manifest, params: req.params, ...named },
      req.protected_paths,
    );
    const now = this.now();
    // Read once, and before the transaction: it can take a while, and the lock is global.
    const who = recipientsOf(req.params);
    const keys =
      who.addresses.length > 0 && who.addresses.length <= MAX_KNOWN_RECIPIENTS
        ? recipientKeys(this.env.dataKey, who.addresses)
        : null;
    // Only a call that can reach these people makes them known.
    const reaches =
      manifest.external && !sendsDraft(req.server, req.tool, req.params);
    const previewOf = (denied: boolean) =>
      redactParams(req.params, manifest, {
        key: derivedKey(this.env.serviceSecret, CONTENT_KEY),
        denied,
      });
    // Only a call that you could stop to be asked about has a kind.
    const asked =
      confirmedGateway && !older && manifest.risk === 2 && !req.reverts
        ? this.trust.keysOf(req, previewOf(false))
        : { trustKey: null, trustWideKey: null };
    const sure = await this.trust.sure({
      ...{ agent: req.agent, server: req.server, tool: req.tool },
      ...{ provenance: req.provenance, approvedAt: null },
      ...{ createdAt: new Date(now), ...asked },
    });
    const summary = summarize({
      server: req.server,
      tool: req.tool,
      params: req.params,
      recipients: who,
      my_domains: req.my_domains ?? [],
      provenance: req.provenance,
      first_time: keys ? await this.newRecipients(keys) : 0,
    });
    // A regular dedupe key is base64url. A hook also binds an exact retry to its session.
    const dedupe = req.hook_key ? `hook:${req.hook_key}:${callHash}` : callHash;
    let released = false;
    const { row, duplicate, apiKill, created } = await this.db.transaction(
      async (tx) => {
        const apiKill = await this.killSwitch(tx, "share");
        await tx.execute(sql`select pg_advisory_xact_lock(${PROPOSE_LOCK})`);
        await this.policies.touchGateway(tx, req.gateway_id);
        const rules = await this.policies.effective(tx);
        // The gateway retrying the same proposal gets the same answer.
        const [same] = await tx
          .select()
          .from(actions)
          .where(eq(actions.id, req.id));
        if (same)
          return { row: same, duplicate: false, apiKill, created: false };
        if (req.waiting_for) {
          const [row] = await tx
            .select()
            .from(actions)
            .where(
              and(
                eq(actions.id, req.waiting_for),
                eq(actions.proposedBy, req.gateway_id),
                or(
                  eq(actions.dedupeKey, dedupe),
                  // An action that ended has no key any more. Its status lets nothing run. Never
                  // take one without a key that did not end: it was allowed, for other params.
                  and(
                    inArray(actions.status, TERMINAL),
                    eq(actions.server, req.server),
                    eq(actions.tool, req.tool),
                  ),
                ),
              ),
            );
          if (!row) throw new NotFoundError("No such call waits here.");
          return { row, duplicate: true, apiKill, created: false };
        }

        const reversed = req.reverts
          ? await this.askedRevert(tx, { ...req, reverts: req.reverts }, own)
          : undefined;
        // Again under the lock: you can have revoked the gateway since.
        const kinds = (await this.policies.isConfirmedGateway(
          req.gateway_id,
          tx,
        ))
          ? asked
          : { trustKey: null, trustWideKey: null };
        const trusted = await this.trust.promoted(tx, kinds, sure);
        const { provenance, detail } = reversed ?? {
          provenance: req.provenance,
          detail: req.provenance_detail,
        };
        const reviewed =
          !req.tool_hash ||
          (await this.tools.known(tx, req.server, req.tool, req.tool_hash));
        const killSwitch = apiKill || req.kill_switch;
        if (!killSwitch) {
          const [held] = await tx
            .select()
            .from(actions)
            .where(
              and(
                eq(actions.dedupeKey, dedupe),
                req.hook_key
                  ? eq(actions.proposedBy, req.gateway_id)
                  : undefined,
                or(
                  and(
                    inArray(actions.status, HELD),
                    or(
                      isNull(actions.expiresAt),
                      gt(actions.expiresAt, new Date(now)),
                    ),
                  ),
                  // After approval or the delay, a hook still needs the original action id.
                  req.hook_key
                    ? and(
                        eq(actions.status, "executing"),
                        isNull(actions.gatewayId),
                        gt(actions.leaseExpiresAt, new Date(now)),
                      )
                    : undefined,
                ),
              ),
            )
            .orderBy(asc(actions.createdAt))
            .limit(1);
          // It waited only for a review of its tool: the same call now gets its own decision.
          if (held?.ruleId === "tool_review" && req.tool_hash && reviewed) {
            released = true;
            await this.move(tx, held, "cancelled", {
              statusReason:
                "you reviewed the tool, and the call was made again",
            });
          } else if (held) {
            if (reversed)
              await this.revertProposed(tx, reversed.row.id, held.id);
            return { row: held, duplicate: true, apiKill, created: false };
          }
        }

        const ruled = withGatewayHold(
          await decide(
            {
              manifest,
              ...named,
              params: req.params,
              provenance,
              ...(detail ? { provenance_detail: detail } : {}),
            },
            {
              kill_switch: killSwitch,
              policies: rules.policies,
              limits: rules.limits,
              protected_paths: req.protected_paths,
              checks,
              ...(trusted ? { trusted } : {}),
              history:
                rules.limits.length > 0
                  ? await this.history(
                      tx,
                      now,
                      req.gateway_id,
                      confirmedGateway,
                    )
                  : [],
              now,
            },
          ),
          req.hold_for_review,
        );
        const decided = reversed ? asRevert(ruled, reversed) : ruled;
        if (unconfirmed && decided.decision === "ASK")
          decided.reason += ` You have a manifest for this tool that you did not confirm. You can do that under Rules on your paired phone, or with ${consentCommand("revisions")}.`;
        // Its hold for a server that can be a revoked one says so already.
        const said =
          decided.rule_id === "gateway_review" &&
          /^(?:maybe_revoked|no_list)$/.test(req.registry_warning ?? "");
        if (req.registry_warning && decided.decision !== "ALLOW" && !said)
          decided.reason += ` ${REGISTRY_WARNINGS[req.registry_warning]}`;
        const note = `The tool "${req.tool}" is new, or its description changed, and you have not reviewed it. You can do that under Rules on your paired phone, or with ${consentCommand("tools")}.`;
        const decision = reviewed
          ? decided
          : decided.decision === "ASK"
            ? {
                ...decided,
                // First, so that no long reason hides it.
                reason: `${note} ${decided.reason}`,
                ...(decided.rule_id === "risk_tier"
                  ? { rule_id: "tool_review" }
                  : {}),
              }
            : withGatewayHold(decided, note, "tool_review");
        const status = STATUS_FOR[decision.decision];
        assertTransition("proposed", status);
        const held = HELD.includes(status);
        const at = new Date(now);
        const undoMs =
          (manifest.undo_window_sec ?? DEFAULT_UNDO_WINDOW_SEC) * 1000;
        const [row] = await tx
          .insert(actions)
          .values({
            id: req.id,
            agent: req.agent,
            server: req.server,
            tool: req.tool,
            action: manifest.action,
            risk: manifest.risk,
            provenance,
            provenanceDetail: storable(detail ?? null),
            decision: decision.decision,
            ruleId: decision.rule_id,
            reason: storable(decision.reason),
            status,
            paramsPreview: previewOf(decision.decision === "DENY"),
            summary,
            recipients: reaches ? keys : null,
            limitParams: storable(limitParams(rules.limits, req.params)),
            ...(held ? sealParams(this.env.dataKey, req.id, req.params) : {}),
            dedupeKey: held ? dedupe : null,
            proposedBy: req.gateway_id,
            // ALLOW: the proposing gateway runs it right away.
            gatewayId: status === "executing" ? req.gateway_id : null,
            createdAt: at,
            updatedAt: at,
            executeAt: status === "staged" ? new Date(now + undoMs) : null,
            expiresAt:
              status === "pending_approval"
                ? new Date(now + this.env.askExpiryMs)
                : null,
            leaseExpiresAt:
              status === "executing" ? new Date(now + this.env.leaseMs) : null,
            finishedAt: status === "denied" ? at : null,
            reverts: reversed?.row.id ?? null,
            ...kinds,
            toolHash: req.tool_hash ?? null,
            people: decision.people ?? 1,
          })
          .returning();
        if (!row) throw new Error("insert returned no row");
        if (reversed) await this.revertProposed(tx, reversed.row.id, row.id);
        await this.audit.append(tx, [proposedEntry(row)]);
        return { row, duplicate: false, apiKill, created: true };
      },
    );

    if (created) this.schedule(row);
    if (released || (created && row.status === "pending_approval"))
      this.notify();
    return {
      id: row.id,
      decision: row.decision,
      rule_id: row.ruleId,
      reason: row.reason,
      status: row.status,
      duplicate,
      kill_switch: apiKill,
      execute_at: iso(row.executeAt),
      expires_at: iso(row.expiresAt),
      idempotency_key: row.id,
    };
  }

  /**
   * How many of these never got an action that ran after you could stop it. An ALLOW does not
   * count: an agent could make an address known with a call that only reads.
   */
  private async newRecipients(keys: string[]): Promise<number> {
    const { rows } = await this.db.execute<{ n: number }>(sql`
      select count(*)::int as n
      from unnest(${sql.param(keys)}::text[]) as key
      where not exists (
        select 1 from ${actions}
        where ${actions.recipients} @> array[key]
          and ${actions.status} = 'done'
          and ${actions.decision} in ('ASK', 'DELAY')
      )`);
    return rows[0]!.n;
  }

  private schedule(row: ActionRow): void {
    const timer =
      row.status === "staged" && row.executeAt
        ? this.timers.fire(row.id, row.executeAt)
        : row.status === "pending_approval" && row.expiresAt
          ? this.timers.expire(row.id, row.expiresAt)
          : undefined;
    timer?.catch((err: unknown) =>
      this.logger.warn(
        `Timer for action ${row.id} not scheduled (${errorText(err)}); the sweep will handle it`,
      ),
    );
  }

  // --- user decisions -----------------------------------------------------------------------

  private expireRow(tx: Tx, row: ActionRow): Promise<ActionRow> {
    return this.move(tx, row, "expired", {
      statusReason: "no answer before the approval window closed",
    });
  }

  private isPast(date: Date | null): boolean {
    return date !== null && date.getTime() <= this.now();
  }

  /** Undo a staged action (or withdraw a pending one) before it runs. */
  async cancel(id: string, via?: Via): Promise<ActionView> {
    const row = await this.db.transaction(async (tx) => {
      await this.lockTrust(tx);
      const row = await this.lock(tx, id);
      if (!canTransition(row.status, "cancelled"))
        throw new ConflictError(
          `Cannot cancel: the action is ${row.status}`,
          row.status,
        );
      const dropped = await this.trust.drop(tx, row);
      const cancelled = await this.move(
        tx,
        row,
        "cancelled",
        { statusReason: "cancelled by the user" },
        "user",
        via,
      );
      await this.untrusted(tx, dropped, "cancelled", via);
      return cancelled;
    });
    if (row.decision === "ASK") this.notify();
    return view(row);
  }

  /**
   * Gateway scope: the gateway lost the reply to this proposal and told the agent it did not
   * run, so it must not run later. Only a held action moves; the gateway can already cancel every
   * held action (kill switch on), so this grants it nothing new.
   */
  async withdraw(
    id: string,
    reason: WithdrawReason = "lost_reply",
  ): Promise<Omit<ActionView, "summary">> {
    const row = await this.db.transaction(async (tx) => {
      await this.killSwitch(tx, "share"); // Like fire(): see lockTrust().
      const row = await this.lock(tx, id);
      if (!HELD.includes(row.status))
        throw new ConflictError(
          `Cannot withdraw: the action is ${row.status}`,
          row.status,
        );
      return this.move(
        tx,
        row,
        "cancelled",
        { statusReason: WITHDRAWN[reason] },
        "agent",
      );
    });
    if (row.decision === "ASK") this.notify();
    return gatewayView(row);
  }

  /**
   * `shown`: the hash of the params the trusted display showed (core `heldParamsMessage` over them as
   * `GET /actions/:id/params` sends them). Refused unless it is the held params' own. If the action
   * needs several people, it waits until the last of them approved it.
   */
  async approve(
    id: string,
    via?: Via,
    shown?: string,
    passkeyId?: string,
  ): Promise<ActionView & { trust_offer?: string }> {
    const result = await this.db.transaction(async (tx) => {
      await requireTrustedDisplay(tx, via, "approve");
      const killSwitch = await this.killSwitch(tx, "share");
      const row = await this.lock(tx, id);
      if (row.status !== "pending_approval")
        return { row, conflict: `Cannot approve: the action is ${row.status}` };
      if (killSwitch)
        return { row, conflict: "Cannot approve while the kill switch is on" };
      if (this.isPast(row.expiresAt)) {
        // Too late: record the expiry (committed), then refuse.
        return {
          row: await this.expireRow(tx, row),
          expired: true,
          conflict: "Cannot approve: the approval window has closed",
        };
      }
      let held: { params: unknown; omitted?: number } | undefined;
      try {
        held = this.heldParams(row);
      } catch {
        // Tampered or copied from another action (AAD): nothing to approve, and never run.
        return {
          row,
          conflict: "Cannot approve: its stored params could not be read",
        };
      }
      // Too large for either trusted display to show in full: it can only be denied.
      if (held?.omitted)
        return { row, conflict: `Cannot approve: ${TOO_LARGE}` };
      if (!shown || shown !== heldParamsHash(held?.params))
        return {
          row,
          conflict: `Cannot approve: these are not the ones this ${via?.via === "token" ? "terminal" : "phone"} showed. Open the action again and review it.`,
        };
      const approvals = await agree(
        tx,
        { op: "approve", target: id },
        via,
        row.people,
        new Date(this.now()),
      );
      if (approvals) {
        await this.audit.append(tx, [
          {
            event_type: "action.approval_added",
            actor: "user",
            action_id: id,
            agent: row.agent,
            payload: {
              ...actionRef(row),
              approvals: approvals.by.length,
              needed: approvals.needed,
              ...via,
            },
          },
        ]);
        return { row, approvals };
      }
      const offer = await this.trust.approved(tx, row, () =>
        openParams(this.env.dataKey, row.id, row),
      );
      const approved = await this.move(
        tx,
        row,
        "approved",
        { approvedAt: new Date(this.now()) },
        "user",
        via,
      );
      return {
        row: await this.move(
          tx,
          approved,
          "executing",
          { leaseExpiresAt: new Date(this.now() + this.env.leaseMs) },
          "user",
          via,
        ),
        offer,
      };
    });
    const { row, conflict, offer, approvals } = result;
    if (result.expired) this.notify();
    if (conflict) throw new ConflictError(conflict, row.status);
    this.notify(passkeyId);
    if (approvals) return view(row, undefined, approvals);
    this.ready.emit("ready");
    return { ...view(row), ...(offer ? { trust_offer: offer } : {}) };
  }

  /**
   * Before the row of an action that you deny or cancel: that can end your trust in its kind, and
   * no proposal may count on it meanwhile. The same order everywhere: settings, this lock, rows.
   */
  private async lockTrust(tx: Tx): Promise<void> {
    // No timer and no claim beside it: they lock an action, then the audit log. One denial locks
    // the audit log, and then more actions.
    await this.killSwitch(tx, "update");
    await tx.execute(sql`select pg_advisory_xact_lock(${PROPOSE_LOCK})`);
  }

  /** After trust.drop(): what waits only because you trusted its kind never runs. */
  private async untrusted(
    tx: Tx,
    dropped: TrustRow[],
    reason: "reset" | "denied" | "cancelled",
    via?: Via,
  ) {
    const all = { cancelled: 0, failed: 0 };
    for (const it of dropped) {
      if (!it.confirmedAt) continue;
      const mine = and(
        ...(isWide(it.subject)
          ? [
              eq(actions.trustWideKey, it.key),
              eq(actions.ruleId, "trust_model"),
            ]
          : [eq(actions.trustKey, it.key), eq(actions.ruleId, "trust")]),
        isNull(actions.finishedAt),
      );
      const set = { statusReason: "you do not trust such calls any more" };
      const stop = (from: ActionStatus, to: ActionStatus, where = mine) =>
        this.moveAll(tx, [from], to, where, set, "user", via);
      const cancelled = (await stop("staged", "cancelled")).length;
      const failed = (
        await stop("executing", "failed", and(mine, isNull(actions.gatewayId)))
      ).length;
      const counts = { cancelled, failed };
      await this.trust.record(tx, "trust.reset", it, {
        ...{ reason, ...counts, ...via },
      });
      all.cancelled += cancelled;
      all.failed += failed;
    }
    return all;
  }

  /** Tightens: you want to be asked again. */
  async resetTrust(id: string, via?: Via) {
    return this.db.transaction(async (tx) => {
      await this.lockTrust(tx);
      const row = await this.trust.row(id, tx);
      const dropped = await this.trust.drop(tx, this.trust.covering(row));
      return { id, ...(await this.untrusted(tx, dropped, "reset", via)) };
    });
  }

  async deny(id: string, via?: Via, passkeyId?: string): Promise<ActionView> {
    const { row, conflict, expired } = await this.db.transaction(async (tx) => {
      await this.lockTrust(tx);
      const row = await this.lock(tx, id);
      if (row.status !== "pending_approval")
        return { row, conflict: `Cannot deny: the action is ${row.status}` };
      if (this.isPast(row.expiresAt))
        return {
          row: await this.expireRow(tx, row),
          expired: true,
          conflict: "Cannot deny: the approval window has closed",
        };
      const dropped = await this.trust.drop(tx, row);
      const denied = await this.move(
        tx,
        row,
        "denied",
        { statusReason: "denied by the user" },
        "user",
        via,
      );
      await this.untrusted(tx, dropped, "denied", via);
      return { row: denied, conflict: undefined };
    });
    if (expired) this.notify();
    if (conflict) throw new ConflictError(conflict, row.status);
    this.notify(passkeyId);
    return view(row);
  }

  // --- timers ---------------------------------------------------------------------------------

  /** The undo window ended: staged -> executing, unless it was cancelled meanwhile. */
  async fire(id: string): Promise<"fired" | "skipped" | "early"> {
    const result = await this.db.transaction(async (tx) => {
      const killSwitch = await this.killSwitch(tx, "share");
      const [row] = await tx
        .select()
        .from(actions)
        .where(eq(actions.id, id))
        .for("update");
      if (row?.status !== "staged") return "skipped";
      if (killSwitch) {
        await this.move(tx, row, "cancelled", { statusReason: "kill switch" });
        return "skipped";
      }
      if (row.executeAt && !this.isPast(row.executeAt)) return "early";
      await this.move(tx, row, "executing", {
        leaseExpiresAt: new Date(this.now() + this.env.leaseMs),
      });
      return "fired";
    });
    if (result === "fired") this.ready.emit("ready");
    return result;
  }

  /** An ASK nobody answered in time: pending_approval -> expired. */
  async expire(id: string): Promise<boolean> {
    const expired = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(actions)
        .where(eq(actions.id, id))
        .for("update");
      if (row?.status !== "pending_approval" || !this.isPast(row.expiresAt))
        return false;
      await this.expireRow(tx, row);
      return true;
    });
    if (expired) this.notify();
    return expired;
  }

  private async failLapsed(id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.killSwitch(tx, "share"); // Like fire(): see lockTrust().
      const row = await this.lock(tx, id);
      if (row.status !== "executing" || !this.isPast(row.leaseExpiresAt))
        return;
      await this.move(tx, row, "failed", {
        statusReason: row.gatewayId
          ? "the gateway did not report a result in time"
          : awaitingHook(row)
            ? "Claude Code did not retry the call in time"
            : "no gateway picked the action up in time",
      });
    });
  }

  /** Backstop for lost timers and crashed gateways; runs every minute without Redis. */
  async sweep(): Promise<void> {
    await this.audit.appendNow(this.refusals.drain(this.now()));
    const now = new Date(this.now());
    const sweepDue = async (
      status: ActionStatus,
      column: PgColumn,
      run: (id: string) => Promise<unknown>,
    ) => {
      let after: string | undefined;
      for (;;) {
        const batch = await this.db
          .select({ id: actions.id })
          .from(actions)
          .where(
            and(
              eq(actions.status, status),
              lte(column, now),
              after ? gt(actions.id, after) : undefined,
            ),
          )
          .orderBy(asc(actions.id))
          .limit(SWEEP_BATCH);
        for (const { id } of batch) await run(id);
        if (batch.length < SWEEP_BATCH) break;
        after = batch.at(-1)?.id;
      }
    };
    await sweepDue("staged", actions.executeAt, (id) => this.fire(id));
    await sweepDue("pending_approval", actions.expiresAt, (id) =>
      this.expire(id),
    );
    await sweepDue("executing", actions.leaseExpiresAt, (id) =>
      this.failLapsed(id),
    );
    await this.db
      .update(actions)
      .set({ paramsCiphertext: null, paramsNonce: null, keyVersion: null })
      .where(
        and(
          inArray(actions.status, TERMINAL),
          isNotNull(actions.paramsCiphertext),
        ),
      );
    await this.db
      .delete(undoCalls)
      .where(lte(undoCalls.createdAt, new Date(this.now() - UNDO_KEPT_MS)));
    await this.trust.sweep();
    await this.db
      .update(actions)
      .set({ limitParams: {} })
      .where(
        and(
          lte(actions.createdAt, new Date(this.now() - LONGEST_WINDOW_MS)),
          sql`${actions.limitParams} <> '{}'::jsonb`,
        ),
      );
  }

  // --- the gateway executor -----------------------------------------------------------------

  /**
   * Hands actions whose time has come (undo window over, or approved) to a gateway, each exactly
   * once: the row is locked and stamped with the gateway's id. Long-polls up to `wait_ms`.
   */
  async claim(
    req: ClaimRequest,
    signal?: AbortSignal,
    /** A gateway of an older version refuses a reply that has fields it does not know. */
    older = false,
  ): Promise<ClaimResponse> {
    const deadline = performance.now() + req.wait_ms;
    for (;;) {
      // A gateway that hung up gets nothing: what it was handed would never run.
      if (signal?.aborted || this.closing.signal.aborted)
        return { kill_switch: false, actions: [] };
      const result = await this.tryClaim(req, older);
      const left = deadline - performance.now();
      if (
        result.actions.length > 0 ||
        result.reverts ||
        result.kill_switch ||
        left <= 0 ||
        signal?.aborted ||
        this.closing.signal.aborted
      )
        return result;
      await this.waitForReady(Math.min(left, 1000), signal);
    }
  }

  private async waitForReady(ms: number, signal?: AbortSignal): Promise<void> {
    const done = new AbortController();
    const stop = AbortSignal.any([
      done.signal,
      this.closing.signal,
      ...(signal ? [signal] : []),
    ]);
    try {
      await Promise.race([
        once(this.ready, "ready", { signal: stop }),
        sleep(ms, undefined, { signal: stop }),
      ]);
    } catch {
      // aborted: the caller re-checks why
    } finally {
      done.abort();
    }
  }

  private async tryClaim(
    { gateway_id, servers, hook }: ClaimRequest,
    older: boolean,
  ): Promise<ClaimResponse> {
    return this.db.transaction(async (tx) => {
      const killSwitch = await this.killSwitch(tx, "share");
      if (killSwitch || servers.length === 0)
        return { kill_switch: killSwitch, actions: [] };
      const now = this.now();
      const rows = await tx
        .select()
        .from(actions)
        .where(
          and(
            eq(actions.status, "executing"),
            isNull(actions.gatewayId),
            // Only the gateway that proposed it, which checks it against its own record.
            eq(actions.proposedBy, gateway_id),
            hook
              ? and(
                  eq(actions.id, hook.id),
                  like(actions.dedupeKey, `hook:${hook.key}:%`),
                )
              : or(
                  isNull(actions.dedupeKey),
                  notLike(actions.dedupeKey, "hook:%"),
                ),
            inArray(actions.server, servers),
            gt(actions.leaseExpiresAt, new Date(now)),
          ),
        )
        .orderBy(asc(actions.id))
        .limit(CLAIM_BATCH)
        .for("update", { skipLocked: true });
      const claimed: ClaimedAction[] = [];
      for (const row of rows) {
        let params: Record<string, unknown>;
        try {
          params = openParams(this.env.dataKey, row.id, row);
        } catch (err) {
          await this.move(tx, row, "failed", {
            statusReason: `could not read the stored params (${errorText(err)})`,
          });
          continue;
        }
        await tx
          .update(actions)
          .set({
            gatewayId: gateway_id,
            leaseExpiresAt: new Date(now + this.env.leaseMs),
            updatedAt: new Date(now),
          })
          .where(eq(actions.id, row.id));
        claimed.push({
          id: row.id,
          server: row.server,
          tool: row.tool,
          params,
          idempotency_key: row.id,
          // Only the approver scope sets approved_at.
          via: row.approvedAt ? "approval" : "undo_window",
        });
      }
      await this.audit.append(
        tx,
        rows
          .filter((row) => claimed.some((c) => c.id === row.id))
          .map((row) => ({
            event_type: "action.claimed",
            actor: "agent" as const,
            action_id: row.id,
            agent: row.agent,
            payload: { ...actionRef(row), gateway_id },
          })),
      );
      const reverts =
        hook || older ? [] : await this.takeReverts(tx, gateway_id, servers);
      return {
        kill_switch: false,
        actions: claimed,
        ...(reverts.length > 0 ? { reverts } : {}),
        ...(older || this.env.leaseMs === DEFAULT_LEASE_MS
          ? {}
          : { lease_ms: this.env.leaseMs }),
      };
    });
  }

  /** executing -> done | failed, only from the gateway that holds the action. */
  async report(
    id: string,
    req: ReportRequest,
  ): Promise<Omit<ActionView, "summary">> {
    // Before the transaction: with a second connection for each, many reports would block the API.
    const own = req.undo ? await this.policies.confirmedManifests() : {};
    const row = await this.db.transaction(async (tx) => {
      const row = await this.lock(tx, id);
      if (row.status !== "executing")
        throw new ConflictError(
          `Cannot report: the action is ${row.status}`,
          row.status,
        );
      if (row.gatewayId !== req.gateway_id)
        throw new ConflictError(
          "Cannot report: another gateway holds this action",
          row.status,
        );
      if (req.undo && req.status === "done")
        await this.keepUndo(tx, row, req.undo, own);
      return this.move(
        tx,
        row,
        req.status,
        {
          error: req.error ?? null,
          ...(req.status === "failed"
            ? { statusReason: "the tool call failed" }
            : {}),
        },
        "agent",
      );
    });
    return gatewayView(row);
  }

  /** Actions a gateway ran (risk 0) or refused on its own while the API was unreachable. */
  async replay(
    gatewayId: string,
    events: readonly OfflineAction[],
  ): Promise<{ inserted: number }> {
    let inserted = 0;
    for (const e of events) {
      if (e.status === "denied") assertTransition("proposed", "denied");
      else {
        assertTransition("proposed", "executing");
        assertTransition("executing", e.status);
      }
      const created = await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(actions)
          .values({
            id: e.id,
            agent: e.agent,
            server: e.server,
            tool: e.tool,
            action: e.action,
            risk: e.risk,
            provenance: e.provenance,
            provenanceDetail: e.provenance_detail ?? null,
            decision: e.decision,
            ruleId: e.rule_id,
            reason: e.reason,
            status: e.status,
            statusReason:
              "decided by the gateway while the API was unreachable",
            paramsPreview: e.params_preview,
            limitParams: {},
            proposedBy: gatewayId,
            gatewayId,
            error: e.error ?? null,
            createdAt: new Date(e.created_at),
            updatedAt: new Date(this.now()),
            finishedAt: new Date(e.finished_at),
          })
          .onConflictDoNothing()
          .returning();
        if (!row) return false;
        // Recorded with their original times, marked as replayed from the gateway's offline log.
        await this.audit.append(tx, [
          proposedEntry(row, "offline_replay"),
          {
            ...transition(row, null, "agent"),
            source: "offline_replay",
            occurred_at: new Date(e.finished_at),
          },
        ]);
        return true;
      });
      if (created) inserted += 1;
    }
    return { inserted };
  }

  // --- kill switch ----------------------------------------------------------------------------

  private async cancelHeldIn(
    tx: Tx,
    actor: Actor,
    via?: Via,
    revokedGateway?: string,
  ) {
    const where =
      revokedGateway === undefined
        ? undefined
        : eq(actions.proposedBy, revokedGateway);
    const reason =
      revokedGateway === undefined ? "kill switch" : "gateway revoked";
    const cancelled = await this.moveAll(
      tx,
      statusesThatCanBecome("cancelled"),
      "cancelled",
      where,
      { statusReason: reason },
      actor,
      via,
    );
    // Undo window over or approved, but no gateway has started it: it must not start now.
    const failed = await this.moveAll(
      tx,
      ["executing"],
      "failed",
      and(isNull(actions.gatewayId), where),
      { statusReason: `${reason}: stopped before it started` },
      actor,
      via,
    );
    // Nor a revert that no gateway has proposed yet.
    await tx
      .update(undoCalls)
      .set({ askedAt: null, askedByYou: null, takenAt: null })
      .where(
        and(
          isNotNull(undoCalls.askedAt),
          where &&
            inArray(
              undoCalls.actionId,
              tx.select({ id: actions.id }).from(actions).where(where),
            ),
        ),
      );
    return {
      counts: { cancelled: cancelled.length, failed: failed.length },
      waitingChanged: cancelled.some((row) => row.decision === "ASK"),
    };
  }

  /**
   * Approver scope: un-confirms a gateway. Its held actions are cancelled and its due-but-unstarted
   * ones stopped; from now on it gets unconfirmed rate limits and its own separate counters.
   */
  async revokeGateway(
    id: string,
    via?: Via,
    shown?: string,
  ): Promise<{
    id: string;
    confirmed: false;
    cancelled: number;
    failed: number;
  }> {
    const result = await this.db.transaction(async (tx) => {
      await requireTrustedDisplay(tx, via, "revoke_gateway");
      // The settings row, exclusively: no approve, fire or claim can slip in meanwhile.
      await this.killSwitch(tx, "update");
      await this.policies.checkGateway(tx, id, shown);
      const [gateway] = await tx
        .update(gateways)
        .set({ confirmedAt: null })
        .where(eq(gateways.id, id))
        .returning({ id: gateways.id });
      if (!gateway) throw new NotFoundError(`No gateway ${id}`);
      const result = await this.cancelHeldIn(tx, "user", via, id);
      await this.audit.append(tx, [
        {
          event_type: "gateway.revoked",
          actor: "user",
          payload: { gateway_id: id, ...result.counts, ...via },
        },
      ]);
      return result;
    });
    if (result.waitingChanged) this.notify();
    return { id, confirmed: false, ...result.counts };
  }

  /** ON cancels every held action; OFF never revives them. */
  async setKillSwitch(
    on: boolean,
    actor: Actor = "user",
    via?: Via,
  ): Promise<KillSwitchResponse> {
    const result = await this.db.transaction(async (tx) => {
      if (!on) await requireTrustedDisplay(tx, via, "kill_switch_off");
      await tx
        .update(settings)
        .set({ killSwitch: on, updatedAt: new Date(this.now()) })
        .where(eq(settings.id, 1));
      const result = on
        ? await this.cancelHeldIn(tx, actor, via)
        : { counts: { cancelled: 0, failed: 0 }, waitingChanged: false };
      await this.audit.append(tx, [
        {
          event_type: on ? "kill_switch.on" : "kill_switch.off",
          actor,
          payload: { ...result.counts, ...via },
        },
      ]);
      return result;
    });
    if (result.waitingChanged) this.notify();
    return { kill_switch: on, ...result.counts };
  }

  /** A gateway's config-file kill switch turned on: same effect, without the API's own flag. */
  async cancelHeld(): Promise<KillSwitchResponse> {
    const result = await this.db.transaction(async (tx) => {
      const killSwitch = await this.killSwitch(tx, "update");
      const change = await this.cancelHeldIn(tx, "agent");
      await this.audit.append(tx, [
        {
          event_type: "kill_switch.file_on",
          actor: "agent",
          payload: change.counts,
        },
      ]);
      return { killSwitch, ...change };
    });
    if (result.waitingChanged) this.notify();
    return { kill_switch: result.killSwitch, ...result.counts };
  }

  async getKillSwitch(session?: { userId: string }) {
    const [row] = await this.db
      .select({ on: settings.killSwitch })
      .from(settings)
      .where(eq(settings.id, 1));
    return {
      kill_switch: row?.on ?? true,
      // Only the owner has a terminal that can decide.
      ...(session
        ? {
            phone_required:
              session.userId !== OWNER_ID || (await phoneRequired(this.db)),
          }
        : {}),
    };
  }

  // --- reads ----------------------------------------------------------------------------------

  async get(id: string, person = OWNER_ID): Promise<ActionView> {
    const [row] = await this.withUndo().where(eq(actions.id, id));
    if (!row) throw new NotFoundError(`No action ${id}`);
    const approvals = await this.approvalsOf([row.actions], person);
    return view(row.actions, this.revertOf(row), approvals.get(id));
  }

  /** Who approved the ones that wait for several people. `you`: `person` did. */
  private async approvalsOf(
    rows: ActionRow[],
    person: string,
  ): Promise<Map<string, ApprovalsShown>> {
    const several = rows.filter(
      (row) => row.people > 1 && row.status === "pending_approval",
    );
    const votes = await votesFor(
      this.db,
      "approve",
      several.map((row) => row.id),
    );
    return new Map(
      several.map(({ id, people }) => {
        const by = votes.get(id) ?? [];
        return [
          id,
          {
            needed: people,
            by: by.map((it) => it.name),
            you: by.some((it) => it.id === person),
          },
        ];
      }),
    );
  }

  /** Another gateway's action is the same as none: nobody learns that it is there. */
  async outcome(
    id: string,
    gatewayId: string,
  ): Promise<{ status: ActionOutcome }> {
    const [row] = await this.db
      .select({ status: actions.status })
      .from(actions)
      .where(and(eq(actions.id, id), eq(actions.proposedBy, gatewayId)));
    if (!row) throw new NotFoundError(NO_SUCH_ACTION);
    return { status: actionOutcome(row.status) };
  }

  private withUndo() {
    return this.db
      .select()
      .from(actions)
      .leftJoin(
        undoCalls,
        and(eq(undoCalls.actionId, actions.id), this.undoKept()),
      )
      .leftJoin(reverting, eq(reverting.id, undoCalls.revertId))
      .$dynamic();
  }

  private revertOf({
    undo_calls: undo,
    reverting: by,
  }: {
    undo_calls: UndoRow | null;
    reverting: ActionRow | null;
  }): RevertView | null {
    if (!undo) return null;
    const state = this.isAsked(undo)
      ? "asked"
      : undo.askedAt
        ? "unanswered"
        : by && (by.status === "done" || !isTerminal(by.status))
          ? "proposed"
          : "ready";
    return { state, id: by?.id ?? null, status: by?.status ?? null };
  }

  /** SQL: not too old. The sweep deletes the others a little later. */
  private undoKept() {
    return gt(undoCalls.createdAt, new Date(this.now() - UNDO_KEPT_MS));
  }

  /** The reverse call's params. None if data.key was replaced since. */
  private openUndo(undo: UndoRow): Record<string, unknown> | undefined {
    try {
      return openParams(this.env.dataKey, undoAad(undo.actionId), undo);
    } catch (err) {
      this.logger.warn({
        event: "undo_unreadable",
        id: undo.actionId,
        error: errorText(err),
      });
      return undefined;
    }
  }

  private isAsked({ askedAt }: UndoRow): boolean {
    return askedAt !== null && askedAt.getTime() > this.now() - REVERT_WAIT_MS;
  }

  /**
   * Keeps the call that reverses a finished action. Only your confirmed manifests and the bundled
   * ones name one: neither a tool server nor a program with the gateway's key can add another.
   */
  private async keepUndo(
    tx: Tx,
    row: ActionRow,
    undo: NonNullable<ReportRequest["undo"]>,
    own: OwnManifests,
  ): Promise<void> {
    const rule = undoOf(row, own);
    // Also if you corrected it since: the gateway then made the call from the rule of before.
    if (rule?.tool !== undo.tool || undoHash(rule) !== undo.rule) {
      this.logger.warn({ event: "undo_refused", id: row.id });
      return;
    }
    const sealed = sealParams(this.env.dataKey, undoAad(row.id), undo.params);
    await tx.insert(undoCalls).values({
      actionId: row.id,
      tool: undo.tool,
      rule: undo.rule,
      ...sealed,
      createdAt: new Date(this.now()),
    });
  }

  /**
   * You want to reverse an action that is done. This only notes it. The gateway that ran the action
   * proposes the reverse call, and `propose` lets it wait for your approval.
   */
  async revert(id: string, via?: Via): Promise<ActionView> {
    const own = await this.policies.confirmedManifests();
    await this.db.transaction(async (tx) => {
      if (await this.killSwitch(tx, "share"))
        throw new ConflictError("Cannot revert: the kill switch is on");
      const row = await this.lock(tx, id);
      const [undo] = await tx
        .select()
        .from(undoCalls)
        .where(and(eq(undoCalls.actionId, id), this.undoKept()))
        .for("update");
      if (!undo)
        throw new ConflictError(
          "Cannot revert: Consent Layer has no call that reverses this action",
          row.status,
        );
      if (!sameRule(undo, undoOf(row, own)))
        throw new ConflictError(
          "Cannot revert: the tool's manifest names another reverse call now",
          row.status,
        );
      if (!this.openUndo(undo))
        throw new ConflictError(
          "Cannot revert: the reverse call was stored with an older data.key",
          row.status,
        );
      if (this.isAsked(undo))
        throw new ConflictError(
          "Revert was asked for already. Your gateway proposes it next.",
          row.status,
        );
      const [by] = await tx
        .select()
        .from(actions)
        .where(eq(actions.id, undo.revertId ?? ""));
      if (by && (by.status === "done" || !isTerminal(by.status)))
        throw new ConflictError(
          `Cannot revert: action ${by.id} does it already, and is ${by.status}`,
          row.status,
        );
      await tx
        .update(undoCalls)
        .set({
          askedAt: new Date(this.now()),
          askedByYou: via !== undefined && via.via !== "session",
          takenAt: null,
        })
        .where(eq(undoCalls.actionId, id));
      await this.audit.append(tx, [
        {
          event_type: "action.revert_asked",
          actor: "user",
          action_id: id,
          agent: row.agent,
          payload: { ...actionRef(row), undo_tool: undo.tool, ...via },
        },
      ]);
    });
    this.ready.emit("ready");
    return this.get(id, via?.person);
  }

  /** The reverts that you asked for, of actions that this gateway ran. Each goes out once. */
  private async takeReverts(
    tx: Tx,
    gatewayId: string,
    servers: string[],
  ): Promise<AskedRevert[]> {
    const now = this.now();
    const rows = await tx
      .select()
      .from(undoCalls)
      .innerJoin(actions, eq(actions.id, undoCalls.actionId))
      .where(
        and(
          gt(undoCalls.askedAt, new Date(now - REVERT_WAIT_MS)),
          isNull(undoCalls.takenAt),
          eq(actions.gatewayId, gatewayId),
          inArray(actions.server, servers),
        ),
      )
      .orderBy(asc(undoCalls.askedAt))
      .limit(CLAIM_BATCH)
      .for("update", { of: undoCalls, skipLocked: true });
    if (rows.length === 0) return [];
    await tx
      .update(undoCalls)
      .set({ takenAt: new Date(now) })
      .where(
        inArray(
          undoCalls.actionId,
          rows.map((row) => row.undo_calls.actionId),
        ),
      );
    // One that cannot be read must not stop the claim: approved actions wait for it.
    return rows.flatMap(({ undo_calls: undo, actions: row }) => {
      const params = this.openUndo(undo);
      if (!params) return [];
      const { id, agent, server } = row;
      return [{ id, agent, server, tool: undo.tool, params }];
    });
  }

  /** The action that a proposal reverses, if you asked for exactly this call. */
  private async askedRevert(
    tx: Tx,
    req: ProposeRequest & { reverts: string },
    own: OwnManifests,
  ): Promise<Reversal> {
    const [found] = await tx
      .select()
      .from(undoCalls)
      .innerJoin(actions, eq(actions.id, undoCalls.actionId))
      .where(eq(undoCalls.actionId, req.reverts))
      .for("update", { of: undoCalls });
    const rule = found && undoOf(found.actions, own);
    if (
      !rule ||
      !sameRule(found.undo_calls, rule) ||
      !this.isAsked(found.undo_calls) ||
      found.undo_calls.tool !== req.tool ||
      found.actions.server !== req.server ||
      found.actions.gatewayId !== req.gateway_id ||
      canonicalJson(this.openUndo(found.undo_calls) ?? null) !==
        canonicalJson(req.params)
    )
      throw new ConflictError("You did not ask for this revert");
    return reversal(found.actions, found.undo_calls.askedByYou === true, rule);
  }

  private async revertProposed(
    tx: Tx,
    reverts: string,
    id: string,
  ): Promise<void> {
    await tx
      .update(undoCalls)
      .set({ revertId: id, askedAt: null, askedByYou: null, takenAt: null })
      .where(eq(undoCalls.actionId, reverts));
  }

  /**
   * Erases what finished actions and the audit log say about you and others, up to `before`. What
   * still waits keeps it: you need it to decide.
   */
  async erase(before = new Date(this.now()), via?: Via) {
    if (before.getTime() > this.now())
      throw new BadRequestException("`before` is in the future.");
    return this.db.transaction(async (tx) => {
      let erased = 0;
      for (let count = ERASE_BATCH; count === ERASE_BATCH; erased += count) {
        const batch = tx
          .select({ id: actions.id })
          .from(actions)
          .where(
            and(
              inArray(actions.status, TERMINAL),
              lt(actions.createdAt, before),
              ne(actions.reason, ERASED),
            ),
          )
          .limit(ERASE_BATCH);
        const { rowCount } = await tx
          .update(actions)
          .set({
            reason: ERASED,
            paramsPreview: {},
            provenanceDetail: null,
            summary: null,
            recipients: null,
            trustKey: null,
            trustWideKey: null,
            error: null,
          })
          .where(inArray(actions.id, batch));
        count = rowCount ?? 0;
      }
      await this.trust.erase(tx, before);
      await erasePeople(tx, before);
      // By the action's time, like its details: the call itself can have ended after `before`.
      await tx
        .delete(undoCalls)
        .where(
          inArray(
            undoCalls.actionId,
            tx
              .select({ id: actions.id })
              .from(actions)
              .where(lt(actions.createdAt, before)),
          ),
        );
      const waiting = await tx.$count(
        actions,
        and(
          notInArray(actions.status, TERMINAL),
          lt(actions.createdAt, before),
        ),
      );
      const { through, events, kept } = await this.audit.erase(tx, before);
      const counts = { actions: erased, events, waiting, kept };
      await this.audit.append(tx, [
        {
          event_type: "data.erased",
          actor: "user",
          payload: {
            before: before.toISOString(),
            through_seq: through,
            ...counts,
            ...via,
          },
        },
      ]);
      return counts;
    });
  }

  /** Newest first (by id); `after` is the last id of the previous page. */
  async list(
    status: ActionStatus | undefined,
    limit: number,
    after?: string,
    agent?: string,
    person = OWNER_ID,
  ): Promise<ActionView[]> {
    let before: number | undefined;
    if (after) {
      const [row] = await this.db
        .select({ seq: actions.seq })
        .from(actions)
        .where(eq(actions.id, after));
      if (!row) throw new NotFoundError(`No action ${after}`);
      before = row.seq;
    }
    const rows = await this.withUndo()
      .where(
        and(
          status ? eq(actions.status, status) : undefined,
          agent ? eq(actions.agent, agent) : undefined,
          before === undefined ? undefined : lt(actions.seq, before),
        ),
      )
      .orderBy(desc(actions.seq))
      .limit(limit);
    const approvals = await this.approvalsOf(
      rows.map((row) => row.actions),
      person,
    );
    return rows.map((row) =>
      view(row.actions, this.revertOf(row), approvals.get(row.actions.id)),
    );
  }

  /** Every agent with an action, sorted, the first 200; `truncated` when there are more. */
  async agents(): Promise<{ agents: string[]; truncated: boolean }> {
    // ponytail: DISTINCT scans actions_agent_idx; a table of agents if this gets slow.
    const rows = await this.db
      .selectDistinct({ agent: actions.agent })
      .from(actions)
      .orderBy(actions.agent)
      .limit(MAX_AGENTS + 1);
    return {
      agents: rows.slice(0, MAX_AGENTS).map((r) => r.agent),
      truncated: rows.length > MAX_AGENTS,
    };
  }

  /** What your agents did in the last 24 hours, in numbers, and how many actions wait now. */
  async digest(since = new Date(this.now() - 86_400_000)) {
    const now = this.now();
    const recent = gt(actions.createdAt, since);
    const n = (where: SQL) =>
      sql<number>`count(*) filter (where ${where})::int`;
    const [counts] = await this.db
      .select({
        total: n(recent),
        waiting: n(
          sql`${actions.status} = 'pending_approval' and ${gt(actions.expiresAt, new Date(now))}`,
        ),
        ran: n(sql`${recent} and ${actions.status} = 'done'`),
        failed: n(sql`${recent} and ${actions.status} = 'failed'`),
        denied: n(
          sql`${recent} and ${actions.status} = 'denied' and ${actions.decision} <> 'DENY'`,
        ),
        blocked: n(sql`${recent} and ${actions.decision} = 'DENY'`),
        untrusted: n(
          sql`${recent} and ${actions.provenance} = 'untrusted_content'`,
        ),
      })
      .from(actions)
      .where(or(recent, eq(actions.status, "pending_approval")));
    const count = sql<number>`count(*)::int`;
    const top = await this.db
      .select({ action: actions.action, count })
      .from(actions)
      .where(recent)
      .groupBy(actions.action)
      .orderBy(desc(count), actions.action)
      .limit(10);
    return {
      since: since.toISOString(),
      until: new Date(now).toISOString(),
      ...counts!,
      top,
    };
  }

  /**
   * A held action's params as `params()` sends them (known credentials masked); undefined if
   * none are held. Throws if they cannot be decrypted.
   */
  private heldParams(row: ActionRow) {
    if (!row.paramsCiphertext) return undefined;
    const raw = openParams(this.env.dataKey, row.id, row);
    const params = maskCredentials(raw);
    const omitted = Math.max(omittedValues(raw), omittedValues(params));
    return {
      params,
      secrets_files: secretsFilesIn(raw).files,
      ...(omitted ? { omitted } : {}),
    };
  }

  /**
   * The approval view's payload: a held action's params, decrypted, every one of them (core
   * maskCredentials masks only known credential formats), and the secrets files it names (shown
   * under a warning). Nothing once the action has ended: its params are gone.
   */
  async params(id: string): Promise<{
    held: boolean;
    params?: unknown;
    secrets_files?: string[];
    omitted?: number;
  }> {
    const [row] = await this.db
      .select()
      .from(actions)
      .where(eq(actions.id, id));
    if (!row) throw new NotFoundError(`No action ${id}`);
    const held = this.heldParams(row);
    return held ? { held: true, ...held } : { held: false };
  }

  async ping(): Promise<void> {
    await this.db.execute(sql`select 1`);
  }
}
