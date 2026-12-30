import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ulid } from "ulid";
import {
  type ActionStatus,
  type AskedRevert,
  type ClaimedAction,
  type OfflineAction,
  type PolicySet,
  type RevisionUpload,
  type ProposeRequest,
  type ProposeResponse,
  type ReportRequest,
  type ToolUpload,
  ToolUploadSchema,
  type WithdrawReason,
  NO_SUCH_ACTION,
  actionOutcome,
  canonicalJson,
  decide,
  scanTool,
  toolHash,
  withGatewayHold,
  effectivePolicySet,
  settleManifest,
  policySetHash,
} from "@consent-layer/core";
import {
  ApiRejectedError,
  ApiUnreachableError,
  type ConsentApi,
} from "../src/api-client.js";

/** The key that a test's gateway shares with its API. The daemon refuses one of equal bytes. */
export const SECRET = createHash("sha256").update("a test").digest();

const STATUS = {
  ALLOW: "executing",
  DELAY: "staged",
  ASK: "pending_approval",
  DENY: "denied",
} as const satisfies Record<string, ActionStatus>;
const HELD: ActionStatus[] = ["staged", "pending_approval"];
const RELEASED: ActionStatus[] = ["denied", "cancelled", "expired"];

interface Row {
  req: ProposeRequest;
  res: ProposeResponse;
  status: ActionStatus;
  key: string;
  /** What it is recorded under. */
  action: string;
  at: number;
}

/**
 * In-memory stand-in for apps/api: core decide() with limit history and held-call dedupe, a claim
 * queue, and switches to simulate an outage. The real API (Postgres, row locks) is tested in
 * apps/api; this only lets gateway tests drive every answer the gateway can get.
 */
export function fakeApi() {
  const rows = new Map<string, Row>();
  const due: ClaimedAction[] = [];
  const reverts: AskedRevert[] = [];
  const calls = {
    propose: [] as ProposeRequest[],
    reports: [] as { id: string; req: ReportRequest }[],
    withdrawals: [] as string[],
    withdrawReasons: [] as (WithdrawReason | undefined)[],
    cancelHeld: 0,
    effective: 0,
    replayed: [] as OfflineAction[],
    status: [] as string[],
    uploads: [] as RevisionUpload[],
    toolUploads: [] as ToolUpload[],
  };
  /** Known definitions by server ("name hash"), and the ones that wait, as in tools.service.ts. */
  const pins = new Map<string, Set<string>>();
  const definitions = new Map<string, ToolUpload["tools"][number]>();
  const waiting = new Map<string, { id: string; pins: string[] }>();
  /** Policy revisions: by default every upload is confirmed at once (as if the user had). */
  const revisions: { confirmed?: PolicySet; pending?: PolicySet } = {};
  const rules = () =>
    effectivePolicySet(
      revisions.confirmed,
      revisions.pending ? [revisions.pending] : [],
    );
  const state = {
    down: false,
    /** Every list of tools gets a 4xx, or a 5xx while the API is up. */
    refuseTools: false,
    failTools: false,
    killSwitch: false,
    /** Record the next proposal, then fail as if the reply was lost. */
    loseNextReply: false,
    /** Answer the next proposal with this HTTP status. */
    rejectNext: 0,
    failReports: false,
    /** Runs just before a claim hands actions out (while the reply is "in flight"). */
    beforeHandOut: undefined as (() => void) | undefined,
    /** Confirm uploaded revisions at once (true) or leave them pending (false). */
    autoConfirm: true,
    /** trustKey() of what the user confirmed. A call of such a kind is delayed. */
    trusted: [] as string[],
    /** Fail reads of the effective rules (the re-check then uses its last copy). */
    failEffective: false,
    /** Answer the next proposal with this decision whatever the rules say (a lying API). */
    decideNext: undefined as "DELAY" | "ALLOW" | "ASK" | undefined,
  };
  const check = () => {
    if (state.down) throw new ApiUnreachableError("fake API is down");
  };

  const release = (id: string, via: ClaimedAction["via"]) => {
    const row = rows.get(id);
    if (!row) throw new Error(`no action ${id}`);
    row.status = "executing";
    due.push({
      id,
      server: row.req.server,
      tool: row.req.tool,
      params: row.req.params,
      idempotency_key: id,
      via,
    });
  };

  const api: ConsentApi = {
    async propose(req) {
      check();
      if (state.rejectNext) {
        const status = state.rejectNext;
        state.rejectNext = 0;
        throw new ApiRejectedError(status, `HTTP ${status}`);
      }
      calls.propose.push(req);
      const key = `${req.server}\n${req.tool}\n${canonicalJson(req.params)}`;
      const kill = state.killSwitch || req.kill_switch;
      if (!kill) {
        for (const row of rows.values()) {
          if (row.key === key && HELD.includes(row.status))
            return Promise.resolve({
              ...row.res,
              status: row.status,
              duplicate: true,
            });
        }
      }
      const history = [...rows.values()]
        .filter((r) => !RELEASED.includes(r.status))
        .map((r) => ({
          id: r.req.id,
          action: r.action,
          at: r.at,
          params: r.req.params,
        }));
      const definition = definitions.get(req.tool_hash ?? "");
      const settled = settleManifest(
        { server: req.server, name: req.tool, ...definition },
        req.manifest,
        revisions.confirmed ?? {},
        req.params,
      );
      const decision = withGatewayHold(
        await decide(
          {
            ...settled,
            params: req.params,
            provenance: req.provenance,
            ...(req.provenance_detail
              ? { provenance_detail: req.provenance_detail }
              : {}),
          },
          {
            kill_switch: kill,
            protected_paths: req.protected_paths,
            policies: rules().policies,
            limits: rules().limits,
            history,
          },
        ),
        (req.reverts && `You asked to reverse ${req.reverts}.`) ??
          req.hold_for_review ??
          (req.tool_hash &&
          !pins.get(req.server)?.has(`${req.tool} ${req.tool_hash}`)
            ? "You have not reviewed this tool."
            : undefined),
      );
      if (state.decideNext) {
        decision.decision = state.decideNext;
        state.decideNext = undefined;
      }
      const status = STATUS[decision.decision];
      const res: ProposeResponse = {
        id: req.id,
        ...decision,
        status,
        duplicate: false,
        kill_switch: state.killSwitch,
        execute_at:
          status === "staged"
            ? new Date(Date.now() + 120_000).toISOString()
            : null,
        expires_at:
          status === "pending_approval"
            ? new Date(Date.now() + 3_600_000).toISOString()
            : null,
        idempotency_key: req.id,
      };
      const { action } = settled.manifest;
      rows.set(req.id, { req, res, status, key, action, at: Date.now() });
      if (state.loseNextReply) {
        state.loseNextReply = false;
        throw new ApiUnreachableError("reply lost");
      }
      return Promise.resolve(res);
    },
    async claim(req, signal) {
      const deadline = Date.now() + req.wait_ms;
      for (;;) {
        check();
        // Like the API: a claimer that has gone away is handed nothing.
        if (signal?.aborted) return { kill_switch: false, actions: [] };
        if (state.killSwitch) return { kill_switch: true, actions: [] };
        if (due.length > 0 || reverts.length > 0) {
          state.beforeHandOut?.();
          return {
            kill_switch: false,
            actions: due.splice(0),
            ...(reverts.length > 0 ? { reverts: reverts.splice(0) } : {}),
          };
        }
        if (Date.now() >= deadline || signal?.aborted)
          return { kill_switch: false, actions: [] };
        await sleep(5);
      }
    },
    report(id, req) {
      check();
      if (state.failReports) throw new ApiUnreachableError("report lost");
      calls.reports.push({ id, req });
      const row = rows.get(id);
      if (row) row.status = req.status;
      return Promise.resolve();
    },
    withdraw(id, reason) {
      check();
      calls.withdrawals.push(id);
      calls.withdrawReasons.push(reason);
      const row = rows.get(id);
      if (!row) throw new ApiRejectedError(404, "not found");
      if (!HELD.includes(row.status))
        throw new ApiRejectedError(409, row.status);
      row.status = "cancelled";
      return Promise.resolve();
    },
    actionStatus(id, gatewayId) {
      check();
      calls.status.push(id);
      const row = rows.get(id);
      if (row?.req.gateway_id !== gatewayId)
        throw new ApiRejectedError(404, NO_SUCH_ACTION);
      return Promise.resolve(actionOutcome(row.status));
    },
    killSwitch() {
      check();
      return Promise.resolve(state.killSwitch);
    },
    cancelHeld() {
      check();
      calls.cancelHeld += 1;
      let cancelled = 0;
      for (const row of rows.values()) {
        if (HELD.includes(row.status)) {
          row.status = "cancelled";
          cancelled += 1;
        }
      }
      return Promise.resolve({
        kill_switch: state.killSwitch,
        cancelled,
        failed: 0,
      });
    },
    replay(_gatewayId, actions) {
      check();
      calls.replayed.push(...actions);
      return Promise.resolve();
    },
    uploadRevision(req) {
      check();
      calls.uploads.push(req);
      const { gateway_id: _, ...set }: { gateway_id: string } & PolicySet = req;
      void _;
      if (state.autoConfirm) {
        revisions.confirmed = set;
        revisions.pending = undefined;
      } else revisions.pending = set;
      return Promise.resolve({
        id: ulid(),
        status: state.autoConfirm ? "confirmed" : "pending",
        content_hash: policySetHash(set),
        proposed_by: req.gateway_id,
        created_at: new Date().toISOString(),
        confirmed_at: state.autoConfirm ? new Date().toISOString() : null,
        ...set,
      });
    },
    uploadTools(req) {
      check();
      calls.toolUploads.push(req);
      if (state.failTools) throw new ApiUnreachableError("HTTP 503");
      const { error } = ToolUploadSchema.safeParse(req);
      if (error || state.refuseTools)
        throw new ApiRejectedError(400, "refused");
      const first = !pins.has(req.server);
      const known = pins.get(req.server) ?? new Set();
      pins.set(req.server, known);
      for (const t of req.tools) definitions.set(toolHash(t), t);
      const unknown = req.tools.filter(
        (t) => !known.has(`${t.name} ${toolHash(t)}`),
      );
      const held = unknown.filter((t) => !first || scanTool(t).length > 0);
      for (const t of unknown)
        if (!held.includes(t)) known.add(`${t.name} ${toolHash(t)}`);
      const own = held.map((t) => `${t.name} ${toolHash(t)}`);
      const same = waiting.get(req.server);
      const id = same?.pins.join() === own.join() ? same.id : ulid();
      waiting.set(req.server, { id, pins: own });
      return Promise.resolve({
        review: held.length > 0 ? id : null,
        held: held.map((t) => t.name),
      });
    },
    effectivePolicies() {
      check();
      calls.effective += 1;
      if (state.failEffective) throw new ApiUnreachableError("effective lost");
      return Promise.resolve({
        ...rules(),
        confirmed_revision: revisions.confirmed ? ulid() : null,
        pending_revisions: revisions.pending ? [ulid()] : [],
        trusted: state.trusted,
      });
    },
    health: () => Promise.resolve(!state.down),
  };

  return {
    api,
    calls,
    state,
    rows,
    /** The user approves a pending action: it becomes due on the next claim. */
    approve(id: string) {
      if (rows.get(id)?.status !== "pending_approval")
        throw new Error(`cannot approve ${id}`);
      release(id, "approval");
    },
    /** The user presses Revert: the gateway gets the call that it sent with the result. */
    revert(id: string, over: Partial<AskedRevert> = {}) {
      const undo = calls.reports.find((r) => r.id === id)?.req.undo;
      if (!undo) throw new Error(`no undo for ${id}`);
      const { server, agent } = rows.get(id)!.req;
      reverts.push({ id, server, agent, ...undo, ...over });
    },
    /** The approver confirms the tool definitions that wait. */
    confirmTools(server: string) {
      for (const pin of waiting.get(server)?.pins ?? [])
        pins.get(server)?.add(pin);
    },
    /** The approver confirms the pending revision. */
    confirmPending() {
      if (revisions.pending) revisions.confirmed = revisions.pending;
      revisions.pending = undefined;
    },
    revisions,
    /** The undo window of a staged action ends. */
    fire(id: string) {
      if (rows.get(id)?.status !== "staged")
        throw new Error(`cannot fire ${id}`);
      release(id, "undo_window");
    },
    /**
     * Hands out an action no matter its state, as someone holding the gateway's secret (or a
     * compromised API) could: to test the gateway's own guards.
     */
    handOut(id: string, via: ClaimedAction["via"] = "approval") {
      release(id, via);
    },
    /** Hands out an action with extra fields, e.g. a manifest of the sender's choosing. */
    handOutWith(id: string, extra: Record<string, unknown>) {
      release(id, "undo_window");
      const last = due.at(-1);
      if (last) Object.assign(last, extra);
    },
    /** Hands out an action with altered params (a tampered row). */
    handOutChanged(id: string, params: Record<string, unknown>) {
      release(id, "approval");
      const last = due.at(-1);
      if (last) last.params = params;
    },
  };
}
export type FakeApi = ReturnType<typeof fakeApi>;
