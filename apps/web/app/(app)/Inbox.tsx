"use client";

import { command } from "../../lib/command";
import { approvedSoFar } from "@consent-layer/core/describe";
import Link from "next/link";
import { type Ref, use, useCallback, useEffect, useRef, useState } from "react";
import {
  PreviewTable,
  RiskAndSource,
  WhyAsked,
} from "../../components/ActionPreview";
import { Button, buttonClass } from "../../components/Button";
import { CopyCommand } from "../../components/CopyCommand";
import { Countdown } from "../../components/Countdown";
import { LiveRegion } from "../../components/LiveRegion";
import {
  NotificationsOn,
  NotificationsPrompt,
  useNotifications,
} from "../../components/Notifications";
import { StatusIcon } from "../../components/StatusIcon";
import {
  type Action,
  ActionListSchema,
  ActionSchema,
  CAP,
  approveCommand,
  denyFirst,
  outcome,
  plain,
} from "../../lib/actions";
import { ApiError, api, reasonOf } from "../../lib/api";
import { DisplayContext } from "../../components/AppShell";
import { denyWithPhone } from "../../lib/phone-actions";
import {
  KILL_SWITCH_CHANGED,
  type KillSwitchChange,
  usePolling,
} from "../../lib/use-polling";
import styles from "./Inbox.module.css";

/** The most waiting actions one read lists; the terminal lists them all. */
const MAX = 200;

/**
 * The action on the card. When it leaves the list it stays there until you move on, with what a
 * read of it said in `left`: the action as it is now (decided in the terminal, expired,
 * cancelled), or why the read failed (then nobody knows whether it still waits).
 */
interface Shown {
  action: Action;
  left?: { now: Action } | { error: string };
}
const first = (waiting: Action[]): Shown | null =>
  waiting[0] ? { action: waiting[0] } : null;

const timeOf = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString() : "an unknown time";

const UNCHECKED = "Couldn't check this action. Reload to see it.";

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

/**
 * What waits for you: one action in focus, the rest queued below, oldest first (they expire
 * first). From here you can deny. Approving needs a trusted display: on a paired phone Approve's
 * place opens the action's review page. Other devices point to the phone or terminal. Nothing is shown
 * as done until the API says so.
 */
export function Inbox() {
  const phone = use(DisplayContext) === "phone";
  // Only a paired phone checks (and shows) notifications.
  const notifications = useNotifications(phone);
  const [list, setList] = useState<Action[] | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [full, setFull] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [denyError, setDenyError] = useState("");
  const [denying, setDenying] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [announcement, setAnnouncement] = useState({ text: "", id: 0 });
  // The list and the card as last set, for code that runs after an await.
  const listRef = useRef<Action[]>([]);
  const shownRef = useRef<Shown | null>(null);
  // Denied here: kept out of the list until the API stops listing them, so a read sent before
  // the deny landed cannot bring one back.
  const settled = useRef(new Set<string>());
  // The action a deny is on its way for (one at a time).
  const denyingRef = useRef<string | null>(null);
  // As the kill switch bar last saw it: while it is on nothing waits, and nothing is kept.
  const killSwitchOn = useRef(false);
  const focusNext = useRef(false);
  const focusAlert = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const emptyRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);

  const show = useCallback((next: Shown | null) => {
    shownRef.current = next;
    setShown(next);
  }, []);
  const setWaiting = useCallback((next: Action[]) => {
    listRef.current = next;
    setList(next);
  }, []);
  // A new id each time: the same words twice are still read out twice.
  const announce = useCallback(
    (text: string) => setAnnouncement((a) => ({ text, id: a.id + 1 })),
    [],
  );

  const load = useCallback(async () => {
    let rows: Action[];
    let more: boolean;
    try {
      rows = await api(
        "GET",
        `/actions?status=pending_approval&limit=${MAX}`,
        ActionListSchema,
      );
      // Exactly 200 (the most the API lists at once): one more read says whether more exist.
      const last = rows.at(-1);
      more =
        rows.length === MAX &&
        last !== undefined &&
        (
          await api(
            "GET",
            `/actions?status=pending_approval&limit=1&after=${last.id}`,
            ActionListSchema,
          )
        ).length > 0;
    } catch (err) {
      setLoadError(`Couldn't load waiting actions. ${reasonOf(err)}`);
      return;
    }
    const listed = new Set(rows.map((a) => a.id));
    for (const id of settled.current)
      if (!listed.has(id)) settled.current.delete(id);
    const waiting = rows.filter((a) => !settled.current.has(a.id)).reverse();
    setWaiting(waiting);
    setFull(more);
    setLoadError("");

    const current = shownRef.current;
    if (!current || killSwitchOn.current) return show(first(waiting));
    if (current.left) return; // until you move on
    const id = current.action.id;
    const fresh = waiting.find((a) => a.id === id);
    if (fresh) return show({ action: fresh });
    // Denied here: deny() moves on by itself.
    if (settled.current.has(id) || denyingRef.current === id) return;
    // Gone from the list: past the 200 newest it still waits; otherwise the read says why.
    let left: NonNullable<Shown["left"]>;
    try {
      left = { now: await api("GET", `/actions/${id}`, ActionSchema) };
    } catch (err) {
      left = { error: reasonOf(err) };
    }
    if (shownRef.current !== current || denyingRef.current === id) return;
    if ("now" in left && left.now.status === "pending_approval")
      return show({ action: left.now });
    show({ action: current.action, left });
    const name = plain(current.action.action, CAP.name);
    announce(
      "now" in left
        ? `${name} is no longer waiting. ${outcome(left.now)}`
        : `Couldn't check ${name}. Reload to see it.`,
    );
  }, [show, setWaiting, announce]);
  const refresh = usePolling(load);

  useEffect(() => {
    const onChange = (event: Event) => {
      killSwitchOn.current =
        (event as CustomEvent<KillSwitchChange>).detail?.on === true;
    };
    window.addEventListener(KILL_SWITCH_CHANGED, onChange);
    return () => window.removeEventListener(KILL_SWITCH_CHANGED, onChange);
  }, []);

  // After a deny, a pick from the queue or moving on, focus goes to the card now in focus (or to
  // the end).
  useEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    (headingRef.current ?? emptyRef.current)?.focus();
  }, [shown]);

  useEffect(() => {
    if (!focusAlert.current || !denyError) return;
    focusAlert.current = false;
    alertRef.current?.focus();
  }, [denyError]);

  const moveTo = (next: Shown | null) => {
    focusNext.current = true;
    show(next);
  };

  async function deny(action: Action) {
    // Two clicks in one task both run before React re-renders the button as pending.
    if (denyingRef.current) return;
    denyingRef.current = action.id;
    setDenying(action.id);
    setDenyError("");
    setNotice("");
    try {
      // With a device key it carries the phone's proof, so the audit names the phone. A key the
      // API refuses (re-paired elsewhere) never stops a deny: it goes again without the proof,
      // as the approval page's does.
      await denyWithPhone(action.id).catch((err: unknown) => {
        if (err instanceof ApiError && err.code === "DEVICE_KEY")
          return denyWithPhone(action.id, { proof: false });
        throw err;
      });
      settled.current.add(action.id);
      const rest = listRef.current.filter((a) => a.id !== action.id);
      setWaiting(rest);
      // You may have picked another card meanwhile: it stays.
      if (shownRef.current?.action.id === action.id) moveTo(first(rest));
      const done = `${plain(action.action, CAP.name)} denied. Nothing was sent.`;
      setNotice(done);
      announce(done);
    } catch (err) {
      setDenyError(
        `Couldn't deny ${plain(action.action, CAP.name)}. ${reasonOf(err)}`,
      );
      // The card may change after the next read: keep focus on what happened (once rendered:
      // an empty alert is display: none and cannot take focus).
      focusAlert.current = true;
      refresh();
    } finally {
      denyingRef.current = null;
      setDenying(null);
    }
  }

  const queue = list?.filter((a) => a.id !== shown?.action.id) ?? [];
  const alert = [denyError, loadError].filter(Boolean).join(" ");

  return (
    <div className={styles.inbox}>
      <div className={styles.head}>
        <h1>Inbox</h1>
        {list && list.length > 0 && (
          <p className={styles.count}>{list.length} waiting</p>
        )}
      </div>
      {phone && <NotificationsPrompt notifications={notifications} />}
      <p
        role="alert"
        ref={alertRef}
        tabIndex={-1}
        className={`${styles.alert} enter`}
      >
        {alert}
      </p>
      {notice && (
        <p className={`${styles.notice} enter`}>
          <CheckIcon />
          {notice}
        </p>
      )}
      {list === null ? (
        !loadError && (
          <div className={styles.skeleton}>
            <p className="sr-only">Loading waiting actions…</p>
          </div>
        )
      ) : shown ? (
        <Card
          key={shown.action.id}
          shown={shown}
          headingRef={headingRef}
          denying={denying === shown.action.id}
          blocked={denying !== null}
          onDeny={() => void deny(shown.action)}
          onExpired={refresh}
          onNext={() => moveTo(first(list))}
          hasNext={list.length > 0}
          announce={announce}
        />
      ) : (
        <div className={`${styles.empty} enter`}>
          <h2 ref={emptyRef} tabIndex={-1}>
            Nothing needs you.
          </h2>
          <p>When an agent asks for something, it shows up here.</p>
        </div>
      )}
      {queue.length > 0 && (
        <section aria-labelledby="queue" className={styles.queue}>
          <h2 id="queue">Also waiting</h2>
          <ol>
            {queue.map((a) => (
              <li key={a.id}>
                <button
                  type="button"
                  className={styles.queued}
                  onClick={() => moveTo({ action: a })}
                >
                  <span className={styles.queuedAction}>
                    {plain(a.action, CAP.name)}
                  </span>
                  <span className={styles.queuedMeta}>
                    {plain(a.agent, CAP.name)}, expires at{" "}
                    {timeOf(a.expires_at)}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}
      {full && (
        <p className={styles.more}>
          More are waiting: <code>{command("approve")}</code> lists them all.
        </p>
      )}
      {phone && <NotificationsOn notifications={notifications} />}
      <LiveRegion message={announcement.text} id={announcement.id} />
    </div>
  );
}

function Card({
  shown: { action, left },
  headingRef,
  denying,
  blocked,
  onDeny,
  onExpired,
  onNext,
  hasNext,
  announce,
}: {
  shown: Shown;
  headingRef: Ref<HTMLHeadingElement>;
  /** A deny of this action is on its way. */
  denying: boolean;
  /** A deny of any action is on its way (one at a time). */
  blocked: boolean;
  onDeny: () => void;
  onExpired: () => void;
  onNext: () => void;
  hasNext: boolean;
  announce: (text: string) => void;
}) {
  // The browser's clock says the window closed; only a read can say it expired.
  const [closed, setClosed] = useState(false);
  const name = plain(action.action, CAP.name);
  const first = denyFirst(action);
  const display = use(DisplayContext);
  const command = approveCommand(action.id);
  return (
    <article className={`${styles.card} enter`}>
      <header className={styles.cardHead}>
        <h2 ref={headingRef} tabIndex={-1} className={styles.name}>
          {name}
        </h2>
        <p className={styles.who}>
          {plain(action.agent, CAP.name)} wants to run this (server{" "}
          {plain(action.server, CAP.name)}, tool {plain(action.tool, CAP.name)}
          ).
        </p>
        {action.approvals && !left && (
          <p className={styles.who}>{approvedSoFar(action.approvals)}</p>
        )}
        {action.expires_at && !left && (
          <p className={styles.expiry}>
            <Countdown
              to={action.expires_at}
              running="Expires in"
              ended="Window closed"
              spokenEnd={`The approval window for ${name} closed.`}
              label={name}
              announce={announce}
              onEnd={() => {
                setClosed(true);
                onExpired();
              }}
            />
          </p>
        )}
      </header>
      <RiskAndSource action={action} />
      <PreviewTable action={action} />
      <details className={styles.why}>
        <summary>Why am I asked?</summary>
        <WhyAsked action={action} />
      </details>
      {left ? (
        <div className={styles.left}>
          <p className={styles.leftHead}>
            <StatusIcon
              status={"now" in left ? left.now.status : ""}
              className={styles.icon}
            />
            {"now" in left ? "No longer waiting." : UNCHECKED}
          </p>
          <p>{"now" in left ? outcome(left.now) : left.error}</p>
          <Button variant="secondary" onClick={onNext}>
            {hasNext ? "Next waiting action" : "Close"}
          </Button>
        </div>
      ) : closed ? (
        <p className={styles.expired}>Approval window closed.</p>
      ) : (
        <div className={styles.decide}>
          {display === "other-device" && (
            <p className={styles.command}>
              Approve on your paired phone. <code>{action.id}</code>
            </p>
          )}
          {display === "terminal" && (
            <p className={styles.command}>
              Approve in your terminal: <code>{command}</code>
            </p>
          )}
          {/* Deny always left, Approve's place always right: same size on every card. One of the
              two is filled (primary): Deny when content the agent read asked or a value needs review.
              Red is kept for errors and the kill switch. */}
          <div className={styles.buttons}>
            <Button
              variant={first ? "primary" : "secondary"}
              block
              pending={denying}
              pendingLabel="Denying…"
              blocked={blocked}
              onClick={onDeny}
            >
              Deny
            </Button>
            {display === "phone" ? (
              <Link
                href={`/approvals/${action.id}`}
                className={buttonClass(first ? "secondary" : "primary", true)}
              >
                {action.approvals?.you ? "Review" : "Review and approve"}
              </Link>
            ) : display === "other-device" ? (
              <CopyCommand
                key="action"
                command={action.id}
                label="Copy action ID"
                variant={first ? "secondary" : "primary"}
                block
              />
            ) : display === "terminal" ? (
              <CopyCommand
                key="terminal"
                command={command}
                label="Copy approve command"
                variant={first ? "secondary" : "primary"}
                block
              />
            ) : null}
          </div>
        </div>
      )}
    </article>
  );
}
