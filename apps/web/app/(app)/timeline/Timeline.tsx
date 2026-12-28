"use client";

import { HOOK_WAITING } from "@consent-layer/core/describe";
import { STATUS_WORDS } from "@consent-layer/core/action-words";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  PreviewTable,
  RiskAndSource,
  WarnIcon,
  WhyAsked,
} from "../../../components/ActionPreview";
import { Button } from "../../../components/Button";
import { Countdown } from "../../../components/Countdown";
import { LiveRegion } from "../../../components/LiveRegion";
import { StatusIcon } from "../../../components/StatusIcon";
import {
  type Action,
  ActionListSchema,
  ActionSchema,
  AgentsSchema,
  CAP,
  type VerifyReport,
  VerifyReportSchema,
  mergeFirstPage,
  plain,
  revertOpen,
} from "../../../lib/actions";
import { ApiError, api } from "../../../lib/api";
import { askRevert } from "../../../lib/phone-actions";
import { usePolling } from "../../../lib/use-polling";
import styles from "./Timeline.module.css";

const PAGE = 50;
const CANCELLED = "Cancelled before it ran.";
const RELOADED = "Newer actions arrived. Older rows were reloaded.";
/** An agent's name in the filter: short enough that one long name cannot stretch the control. */
const OPTION_MAX = 60;
const NO_ANSWER =
  "Your gateway did not propose it. Start your MCP client, then try again.";
/** Older rows with an open revert that are read again each time. */
const MAX_OPEN = 10;
/** Audit problems and warnings listed; the rest are counted. */
const MAX_LISTED = 20;

const reasonOf = (err: unknown) =>
  err instanceof ApiError ? err.reason : "Reload the page to try again.";

function whenOf(iso: string | null): string {
  const time = iso ? new Date(iso) : null;
  return time && !Number.isNaN(time.getTime())
    ? time.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "an unknown time";
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const statusWords = (status: string) =>
  STATUS_WORDS.get(status) ?? plain(status, CAP.name);

/** What to say when a gateway took up the revert of a row that was `asked` before, or did not. */
function revertNews(before: Action[], now: Action[]): string {
  const asked = new Set(
    before.filter((a) => a.revert?.state === "asked").map((a) => a.id),
  );
  return now
    .filter((a) => asked.has(a.id) && a.revert?.state !== "asked")
    .map(({ action, revert }) => {
      const name = plain(action, CAP.name);
      if (revert?.state === "unanswered") return `Revert ${name}. ${NO_ANSWER}`;
      return revert?.status === "pending_approval"
        ? `The revert of ${name} waits in the inbox.`
        : `The revert of ${name}: ${statusWords(revert?.status ?? "cancelled")}.`;
    })
    .join(" ");
}

const CheckIcon = () => (
  <svg className={styles.icon} viewBox="0 0 20 20" aria-hidden="true">
    <path
      d="m4 10.5 4 4 8-9"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

type Focus =
  | { to: "name" | "status" | "revert"; id: string }
  | { to: "end" }
  | { to: "alert" }
  // Rows were dropped: if focus was on one of them, it goes to the notice that says so.
  | { to: "notice" };

/**
 * Every action, newest first, 50 at a time. Staged actions count down to their run and can be
 * cancelled; waiting ones point to the inbox; a finished one may have a Revert, which only asks for
 * a new action that waits like any other. Nothing is shown as done until the API says so.
 */
export function Timeline() {
  const [rows, setRows] = useState<Action[] | null>(null);
  const [end, setEnd] = useState(false);
  const [agents, setAgents] = useState<{
    agents: string[];
    truncated: boolean;
  } | null>(null);
  const [agent, setAgent] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [agentsError, setAgentsError] = useState("");
  const [actionError, setActionError] = useState("");
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [cancelled, setCancelled] = useState<ReadonlySet<string>>(new Set());
  // Newer actions filled a whole page: the older rows were dropped (they may have had a gap).
  const [reloaded, setReloaded] = useState(false);
  const [announcement, setAnnouncement] = useState({ text: "", id: 0 });

  // The rows as last set, for code that runs after an await (every change goes through commit).
  const rowsRef = useRef<Action[] | null>(null);
  const commit = useCallback((next: Action[] | null) => {
    rowsRef.current = next;
    setRows(next);
  }, []);
  // A new id each time: the same words twice are still read out twice.
  const announce = useCallback(
    (text: string) => setAnnouncement((a) => ({ text, id: a.id + 1 })),
    [],
  );

  // The agent shown, read by every request (a handler sets it before the next render).
  const agentRef = useRef<string | null>(null);
  // Bumped when the agent changes: a reply for the one before is dropped.
  const generation = useRef(0);
  // The next first page read is the first for this agent: it decides whether there is more.
  const fresh = useRef(true);
  // Cancel replies: they win over a read that left before the cancel landed, until a read agrees.
  const settled = useRef(new Map<string, Action>());
  const busy = useRef({
    older: false,
    cancel: false,
    revert: false,
    agents: false,
  });
  const [reverting, setReverting] = useState<string | null>(null);
  // Bumped when a revert is asked for: a read that left before it still offers the button.
  const reverts = useRef(0);
  const focus = useRef<Focus | null>(null);
  const names = useRef(new Map<string, HTMLElement>());
  const statuses = useRef(new Map<string, HTMLElement>());
  const endRef = useRef<HTMLParagraphElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  // A list of agents read while the filter had focus (its picker may be open): applied on blur, so
  // the options never change under the pointer.
  const heldAgents = useRef<{ agents: string[]; truncated: boolean } | null>(
    null,
  );
  const agentsShown = useRef(false);
  const reloadedRef = useRef(false);
  // Bumped each time a read drops the older rows: an older page read before it no longer fits.
  const reloads = useRef(0);

  const query = (after?: string) => {
    const q = new URLSearchParams({ limit: String(PAGE) });
    if (agentRef.current) q.set("agent", agentRef.current);
    if (after) q.set("after", after);
    return `/actions?${q.toString()}`;
  };

  const overlay = (list: Action[]) =>
    list.map((a) => {
      const reply = settled.current.get(a.id);
      if (!reply) return a;
      if (reply.status !== a.status) return reply;
      settled.current.delete(a.id);
      return a;
    });

  const load = useCallback(async () => {
    const mine = generation.current;
    const revertsBefore = reverts.current;
    try {
      const page = await api("GET", query(), ActionListSchema);
      if (mine !== generation.current || revertsBefore !== reverts.current)
        return;
      const loaded = rowsRef.current ?? [];
      const first = new Set(page.map((a) => a.id));
      const open = loaded.filter((a) => revertOpen(a) && !first.has(a.id));
      const again = await Promise.all(
        open
          .slice(0, MAX_OPEN)
          .map((a) =>
            api("GET", `/actions/${a.id}`, ActionSchema).catch(() => a),
          ),
      );
      if (mine !== generation.current || revertsBefore !== reverts.current)
        return;
      const merged = mergeFirstPage(overlay(page), rowsRef.current ?? [], PAGE);
      for (const read of again) {
        const at = merged.rows.findIndex((a) => a.id === read.id);
        if (at >= 0) merged.rows[at] = read;
      }
      const news = revertNews(loaded, merged.rows);
      if (news) announce(news);
      if (merged.reloaded) {
        reloads.current += 1;
        if (listRef.current?.contains(document.activeElement) && !focus.current)
          focus.current = { to: "notice" };
        setEnd(false);
        setReloaded(true);
        if (!reloadedRef.current) announce(RELOADED);
        reloadedRef.current = true;
      }
      const at = document.activeElement?.closest("[id^=revert-]")?.id;
      if (at) focus.current ??= { to: "revert", id: at.slice(7) };
      commit(merged.rows);
      if (fresh.current) {
        fresh.current = false;
        setEnd(page.length < PAGE);
      }
      setLoadError("");
    } catch (err) {
      if (mine === generation.current)
        setLoadError(`Couldn't load the timeline. ${reasonOf(err)}`);
    }
  }, [commit, announce]);
  const refresh = usePolling(load);

  // On load and when the filter gets focus, not on every poll: it scans an index.
  const loadAgents = useCallback(async () => {
    if (busy.current.agents) return;
    busy.current.agents = true;
    try {
      const read = await api("GET", "/agents", AgentsSchema);
      // Held only once a list is on screen: the first one has nothing to pick by mistake.
      if (agentsShown.current && document.activeElement === selectRef.current)
        heldAgents.current = read;
      else {
        agentsShown.current = true;
        setAgents(read);
      }
      setAgentsError("");
    } catch (err) {
      setAgentsError(`Couldn't load the list of agents. ${reasonOf(err)}`);
    } finally {
      busy.current.agents = false;
    }
  }, []);
  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  useEffect(() => {
    const target = focus.current;
    if (!target) return;
    focus.current = null;
    if (target.to === "end") endRef.current?.focus();
    else if (target.to === "alert") alertRef.current?.focus();
    else if (target.to === "notice") {
      // Only if the focused row was dropped (focus fell back to the page).
      if (document.activeElement === document.body) noticeRef.current?.focus();
    } else if (target.to === "revert") {
      // Only if what had the focus is gone.
      if (document.activeElement === document.body)
        document.getElementById(`revert-${target.id}`)?.focus();
    } else
      (target.to === "name" ? names : statuses).current.get(target.id)?.focus();
  }, [rows, end, cancelled, actionError]);

  const options =
    agent !== null && !agents?.agents.includes(agent)
      ? [agent, ...(agents?.agents ?? [])]
      : (agents?.agents ?? []);

  // `shown` is the list the options were rendered from: while the filter has focus it does not
  // change (a fresh read waits for blur), so the index picks the name that was on screen.
  function choose(shown: string[], value: string) {
    const next = value === "" ? null : (shown[Number(value)] ?? null);
    agentRef.current = next;
    generation.current += 1;
    fresh.current = true;
    setAgent(next);
    commit(null);
    setEnd(false);
    setReloaded(false);
    reloadedRef.current = false;
    setLoadError("");
    setActionError("");
    refresh();
  }

  async function showOlder() {
    const last = rowsRef.current?.at(-1);
    if (busy.current.older || !last) return;
    busy.current.older = true;
    setLoadingOlder(true);
    setActionError("");
    const mine = generation.current;
    const reloadsBefore = reloads.current;
    try {
      const page = overlay(await api("GET", query(last.id), ActionListSchema));
      // Read on from a row no longer last (a reload dropped it): adding it would open a gap.
      if (
        mine !== generation.current ||
        reloadsBefore !== reloads.current ||
        rowsRef.current?.at(-1)?.id !== last.id
      )
        return;
      focus.current = page[0] ? { to: "name", id: page[0].id } : { to: "end" };
      const current = rowsRef.current ?? [];
      const have = new Set(current.map((a) => a.id));
      commit([...current, ...page.filter((a) => !have.has(a.id))]);
      setEnd(page.length < PAGE);
      setReloaded(false);
      reloadedRef.current = false;
    } catch (err) {
      setActionError(`Couldn't load older actions. ${reasonOf(err)}`);
    } finally {
      busy.current.older = false;
      setLoadingOlder(false);
    }
  }

  async function cancel(action: Action) {
    // Two clicks in one task both run before React re-renders the button as pending.
    if (busy.current.cancel) return;
    busy.current.cancel = true;
    setCancelling(action.id);
    setActionError("");
    try {
      const reply = await api(
        "POST",
        `/actions/${action.id}/cancel`,
        ActionSchema,
      );
      settled.current.set(reply.id, reply);
      focus.current = { to: "status", id: reply.id };
      setCancelled((ids) => new Set(ids).add(reply.id));
      commit(
        rowsRef.current?.map((a) => (a.id === reply.id ? reply : a)) ?? null,
      );
    } catch (err) {
      setActionError(
        `Couldn't cancel ${plain(action.action, CAP.name)}. ${reasonOf(err)}`,
      );
      // The row may lose its Cancel button on the next read: keep focus on what happened (once
      // rendered: an empty alert is display: none and cannot take focus).
      focus.current = { to: "alert" };
      refresh();
    } finally {
      busy.current.cancel = false;
      setCancelling(null);
    }
  }

  async function revert(action: Action) {
    if (busy.current.revert) return;
    busy.current.revert = true;
    setReverting(action.id);
    setActionError("");
    const name = plain(action.action, CAP.name);
    try {
      const reply = await askRevert(action.id);
      reverts.current += 1;
      focus.current = { to: "revert", id: reply.id };
      commit(
        rowsRef.current?.map((a) => (a.id === reply.id ? reply : a)) ?? null,
      );
      announce(`You asked to revert ${name}. Your gateway proposes it next.`);
    } catch (err) {
      setActionError(`Couldn't revert ${name}. ${reasonOf(err)}`);
      focus.current = { to: "alert" };
    } finally {
      refresh();
      busy.current.revert = false;
      setReverting(null);
    }
  }

  const alert = [actionError, loadError, agentsError].filter(Boolean).join(" ");
  const selected = agent === null ? "" : String(options.indexOf(agent));

  return (
    <div className={styles.timeline}>
      <h1>Timeline</h1>
      <div className={styles.tools}>
        <div className={styles.field}>
          <label htmlFor="agent-filter">Agent</label>
          <select
            id="agent-filter"
            ref={selectRef}
            className={styles.select}
            value={selected}
            onChange={(event) => choose(options, event.target.value)}
            onFocus={() => void loadAgents()}
            onBlur={() => {
              if (!heldAgents.current) return;
              setAgents(heldAgents.current);
              heldAgents.current = null;
            }}
            aria-describedby={agents?.truncated ? "agents-cut" : undefined}
          >
            <option value="">All agents</option>
            {/* The value is the index: no attribute is built from API text. */}
            {options.map((name, i) => (
              <option key={i} value={String(i)}>
                {plain(name, OPTION_MAX)}
              </option>
            ))}
          </select>
          {agents?.truncated && (
            <p id="agents-cut" className={styles.hint}>
              More agents exist. Showing the first 200.
            </p>
          )}
        </div>
        <AuditCheck />
      </div>
      <p
        role="alert"
        ref={alertRef}
        tabIndex={-1}
        className={`${styles.alert} enter`}
      >
        {alert}
      </p>
      {reloaded && (
        <p ref={noticeRef} tabIndex={-1} className={`${styles.notice} enter`}>
          {RELOADED}
        </p>
      )}
      {rows === null ? (
        !loadError && (
          <div className={styles.skeleton}>
            <p className="sr-only">Loading the timeline…</p>
          </div>
        )
      ) : rows.length === 0 ? (
        <div className={`${styles.empty} enter`}>
          <h2>
            {agent === null
              ? "Nothing here yet."
              : "No actions from this agent."}
          </h2>
          <p>Every action an agent asks for shows up here.</p>
        </div>
      ) : (
        <>
          <ol ref={listRef} aria-label="Actions" className={styles.list}>
            {rows.map((a) => (
              <Row
                key={a.id}
                action={a}
                cancelledHere={cancelled.has(a.id) && a.status === "cancelled"}
                cancelling={cancelling === a.id}
                onCancel={() => void cancel(a)}
                reverting={reverting === a.id}
                onRevert={() => void revert(a)}
                onDue={refresh}
                announce={announce}
                nameRef={(el) => {
                  if (el) names.current.set(a.id, el);
                  else names.current.delete(a.id);
                }}
                statusRef={(el) => {
                  if (el) statuses.current.set(a.id, el);
                  else statuses.current.delete(a.id);
                }}
              />
            ))}
          </ol>
          {end ? (
            <p ref={endRef} tabIndex={-1} className={styles.end}>
              That&apos;s everything.
            </p>
          ) : (
            <div>
              <Button
                variant="secondary"
                pending={loadingOlder}
                pendingLabel="Loading…"
                onClick={() => void showOlder()}
              >
                Show older
              </Button>
            </div>
          )}
        </>
      )}
      <LiveRegion message={announcement.text} id={announcement.id} />
    </div>
  );
}

function Row({
  action,
  cancelledHere,
  cancelling,
  onCancel,
  reverting,
  onRevert,
  onDue,
  announce,
  nameRef,
  statusRef,
}: {
  action: Action;
  cancelledHere: boolean;
  cancelling: boolean;
  onCancel: () => void;
  reverting: boolean;
  onRevert: () => void;
  onDue: () => void;
  announce: (text: string) => void;
  nameRef: (el: HTMLElement | null) => void;
  statusRef: (el: HTMLElement | null) => void;
}) {
  const name = plain(action.action, CAP.name);
  const when = whenOf(action.created_at);
  const words =
    action.hook && action.status === "executing"
      ? HOOK_WAITING
      : statusWords(action.status);
  return (
    <li className={styles.row}>
      <p ref={statusRef} tabIndex={-1} className={styles.status}>
        <StatusIcon status={action.status} className={styles.icon} />
        {cancelledHere ? CANCELLED : words}
      </p>
      <div className={styles.what}>
        <p ref={nameRef} tabIndex={-1} className={styles.name}>
          {name}
        </p>
        <p className={styles.meta}>
          {plain(action.agent, CAP.name)}, {when}
          {action.reverts && ", reverts an earlier action"}
        </p>
      </div>
      {action.status === "staged" && action.execute_at && (
        <div className={styles.side}>
          <span className={styles.countdown}>
            <Countdown
              to={action.execute_at}
              running={action.hook ? "Retry in" : "Runs in"}
              ended={action.hook ? "Retry now" : "Due now"}
              spokenEnd={
                action.hook
                  ? `Claude Code can retry ${name} now.`
                  : `${name} is due now.`
              }
              label={name}
              announce={announce}
              onEnd={onDue}
            />
          </span>
          <Button
            variant="secondary"
            pending={cancelling}
            pendingLabel="Cancelling…"
            onClick={onCancel}
          >
            Cancel<span className="sr-only"> {name}</span>
          </Button>
        </div>
      )}
      {action.status === "pending_approval" && (
        <div className={styles.side}>
          <Link href="/" className={styles.inboxLink}>
            Waiting for you in the inbox
          </Link>
        </div>
      )}
      {action.revert && (
        // It takes the focus after a press: what is in it changes, and it stays.
        <div id={`revert-${action.id}`} tabIndex={-1} className={styles.side}>
          <RevertState
            name={name}
            revert={action.revert}
            pending={reverting}
            onRevert={onRevert}
          />
        </div>
      )}
      <details className={styles.details}>
        <summary>
          Details
          <span className="sr-only">
            {" "}
            of {name}, {when}
          </span>
        </summary>
        <div className={styles.detailsBody}>
          <RiskAndSource action={action} />
          <PreviewTable action={action} />
          <WhyAsked action={action} record />
        </div>
      </details>
    </li>
  );
}

/** "Revert" on a finished action, or how far its revert is. */
function RevertState({
  name,
  revert: { state, status },
  pending,
  onRevert,
}: {
  name: string;
  revert: NonNullable<Action["revert"]>;
  pending: boolean;
  onRevert: () => void;
}) {
  if (state === "asked") return "Asked. Waiting for your gateway.";
  if (state === "proposed") {
    if (status === "done") return "Reverted";
    return status === "pending_approval" ? (
      <Link href="/" className={styles.inboxLink}>
        Revert waiting in the inbox
      </Link>
    ) : (
      `Revert: ${statusWords(status ?? "")}`
    );
  }
  return (
    <>
      <span className={styles.meta}>
        {state === "unanswered"
          ? NO_ANSWER
          : status && `Last revert: ${statusWords(status)}`}
      </span>
      <Button
        variant="secondary"
        pending={pending}
        pendingLabel="Asking…"
        onClick={onRevert}
      >
        Revert<span className="sr-only"> {name}</span>
      </Button>
    </>
  );
}

/** "Verify audit log": recomputes the hash chain and the signed checkpoints (can take a while). */
function AuditCheck() {
  const [pending, setPending] = useState(false);
  const [report, setReport] = useState<VerifyReport | null>(null);
  const [error, setError] = useState("");
  const result = useRef<HTMLElement | null>(null);
  const busy = useRef(false);
  const moveFocus = useRef(false);

  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    result.current?.focus();
  }, [report, error]);

  async function check() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setReport(null);
    setError("");
    try {
      setReport(
        await api("GET", "/audit/verify", VerifyReportSchema, undefined, {
          timeoutMs: 60_000,
        }),
      );
    } catch (err) {
      setError(`Couldn't check the audit log. ${reasonOf(err)}`);
    } finally {
      moveFocus.current = true;
      busy.current = false;
      setPending(false);
    }
  }

  const listed = (items: string[]) => (
    <>
      <ul className={styles.problems}>
        {items.slice(0, MAX_LISTED).map((item, i) => (
          <li key={i}>{plain(item, CAP.message)}</li>
        ))}
      </ul>
      {items.length > MAX_LISTED && <p>and {items.length - MAX_LISTED} more</p>}
    </>
  );

  return (
    // display: contents: the button sits beside the filter, the result on a full row below both.
    <div className={styles.audit}>
      <div className={styles.auditButton}>
        <Button
          variant="secondary"
          pending={pending}
          pendingLabel="Verifying…"
          onClick={() => void check()}
        >
          Verify audit log
        </Button>
      </div>
      {error && (
        <p
          role="alert"
          ref={(el) => {
            result.current = el;
          }}
          tabIndex={-1}
          className={`${styles.alert} ${styles.result} enter`}
        >
          {error}
        </p>
      )}
      {report?.valid && (
        <div className={`${styles.intact} ${styles.result} enter`}>
          <p
            ref={(el) => {
              result.current = el;
            }}
            tabIndex={-1}
            className={styles.intactHead}
          >
            <CheckIcon />
            Audit log intact · {plural(report.events, "event")} ·{" "}
            {plural(report.checkpoints, "signed checkpoint")}
          </p>
          {report.warnings.length > 0 && (
            <>
              <p>Worth knowing:</p>
              {listed(report.warnings)}
            </>
          )}
        </div>
      )}
      {report && !report.valid && (
        <div
          role="alert"
          ref={(el) => {
            result.current = el;
          }}
          tabIndex={-1}
          className={`${styles.failed} ${styles.result} enter`}
        >
          <p className={styles.failedHead}>
            <WarnIcon className={styles.icon} />
            The audit log failed its check.
          </p>
          {report.first_broken && (
            <p>
              First broken link: event {report.first_broken.seq}:{" "}
              {plain(report.first_broken.problem, CAP.message)}
            </p>
          )}
          {report.problems.length > 0 && listed(report.problems)}
          {report.warnings.length > 0 && listed(report.warnings)}
          <p>
            Events, checkpoints or the anchor file were changed or removed
            outside Consent Layer. Leave the database and the anchor file as
            they are (they are the evidence) and check who else can reach them.
          </p>
        </div>
      )}
    </div>
  );
}
