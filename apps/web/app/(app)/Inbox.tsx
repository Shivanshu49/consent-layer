"use client";

import { type Ref, useCallback, useEffect, useRef, useState } from "react";
import {
  PreviewTable,
  RiskAndSource,
  WhyAsked,
} from "../../components/ActionPreview";
import { Button } from "../../components/Button";
import { CopyCommand } from "../../components/CopyCommand";
import { Countdown } from "../../components/Countdown";
import { LiveRegion } from "../../components/LiveRegion";
import {
  type Action,
  ActionListSchema,
  ActionSchema,
  CAP,
  approveCommand,
  denyFirst,
  plain,
} from "../../lib/actions";
import { ApiError, api } from "../../lib/api";
import { usePolling } from "../../lib/use-polling";
import styles from "./Inbox.module.css";

/** The most waiting actions one read lists; the terminal lists them all. */
const MAX = 200;
const DENIED = "Denied. Nothing was sent.";

const reasonOf = (err: unknown) =>
  err instanceof ApiError ? err.reason : "Reload the page to try again.";
const timeOf = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString() : "an unknown time";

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
 * first). From here you can deny; approving is in the terminal, so Approve's place holds the
 * command. Nothing is shown as done until the API says so.
 */
export function Inbox() {
  const [list, setList] = useState<Action[] | null>(null);
  const [full, setFull] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [denyError, setDenyError] = useState("");
  const [chosen, setChosen] = useState<string | null>(null);
  const [denying, setDenying] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [announcement, setAnnouncement] = useState("");
  // Denied here: kept out of the list until the API stops listing them, so a read sent before
  // the deny landed cannot bring one back.
  const settled = useRef(new Set<string>());
  const denyingRef = useRef(false);
  const focusNext = useRef(false);
  const focusAlert = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const emptyRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);

  const load = useCallback(async () => {
    try {
      const rows = await api(
        "GET",
        `/actions?status=pending_approval&limit=${MAX}`,
        ActionListSchema,
      );
      const listed = new Set(rows.map((a) => a.id));
      for (const id of settled.current)
        if (!listed.has(id)) settled.current.delete(id);
      setList(rows.filter((a) => !settled.current.has(a.id)).reverse());
      setFull(rows.length >= MAX);
      setLoadError("");
    } catch (err) {
      setLoadError(`Couldn't load waiting actions. ${reasonOf(err)}`);
    }
  }, []);
  const refresh = usePolling(load);
  const announce = useCallback((text: string) => setAnnouncement(text), []);

  // After a deny or a pick from the queue, focus goes to the card now in focus (or to the end).
  useEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    (headingRef.current ?? emptyRef.current)?.focus();
  }, [list, chosen]);

  useEffect(() => {
    if (!focusAlert.current || !denyError) return;
    focusAlert.current = false;
    alertRef.current?.focus();
  }, [denyError]);

  async function deny(action: Action) {
    // Two clicks in one task both run before React re-renders the button as pending.
    if (denyingRef.current) return;
    denyingRef.current = true;
    setDenying(action.id);
    setDenyError("");
    setNotice("");
    try {
      await api("POST", `/actions/${action.id}/deny`, ActionSchema);
      settled.current.add(action.id);
      focusNext.current = true;
      setList((current) => current?.filter((a) => a.id !== action.id) ?? null);
      setChosen(null);
      setNotice(DENIED);
      setAnnouncement(DENIED);
    } catch (err) {
      setDenyError(
        `Couldn't deny ${plain(action.action, CAP.name)}. ${reasonOf(err)}`,
      );
      // The card may be gone after the next read: keep focus on what happened (once rendered:
      // an empty alert is display: none and cannot take focus).
      focusAlert.current = true;
      refresh();
    } finally {
      denyingRef.current = false;
      setDenying(null);
    }
  }

  const focused = list?.find((a) => a.id === chosen) ?? list?.[0];
  const queue = list?.filter((a) => a !== focused) ?? [];
  const alert = [denyError, loadError].filter(Boolean).join(" ");

  return (
    <div className={styles.inbox}>
      <div className={styles.head}>
        <h1>Inbox</h1>
        {list && list.length > 0 && (
          <p className={styles.count}>{list.length} waiting</p>
        )}
      </div>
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
      ) : focused ? (
        <Card
          key={focused.id}
          action={focused}
          headingRef={headingRef}
          denying={denying === focused.id}
          onDeny={() => void deny(focused)}
          onExpired={refresh}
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
                  onClick={() => {
                    focusNext.current = true;
                    setChosen(a.id);
                  }}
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
          More are waiting: <code>pnpm consent:approve</code> lists them all.
        </p>
      )}
      <LiveRegion message={announcement} />
    </div>
  );
}

function Card({
  action,
  headingRef,
  denying,
  onDeny,
  onExpired,
  announce,
}: {
  action: Action;
  headingRef: Ref<HTMLHeadingElement>;
  denying: boolean;
  onDeny: () => void;
  onExpired: () => void;
  announce: (text: string) => void;
}) {
  const [expired, setExpired] = useState(false);
  const name = plain(action.action, CAP.name);
  const first = denyFirst(action);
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
        {action.expires_at && (
          <p className={styles.expiry}>
            <Countdown
              to={action.expires_at}
              running="Expires in"
              ended="Expired"
              spokenEnd={`${name} expired.`}
              label={name}
              announce={announce}
              onEnd={() => {
                setExpired(true);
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
      {expired ? (
        <p className={styles.expired}>Expired. Nothing was run.</p>
      ) : (
        <div className={styles.decide}>
          <p className={styles.command}>
            Approve in your terminal: <code>{command}</code>
          </p>
          {/* Deny always left, Approve's place always right: same size on every card. One of the
              two is filled (primary): Deny when content the agent read asked or a value needs review.
              Red is kept for errors and the kill switch. */}
          <div className={styles.buttons}>
            <Button
              variant={first ? "primary" : "secondary"}
              block
              pending={denying}
              pendingLabel="Denying…"
              onClick={onDeny}
            >
              Deny
            </Button>
            <CopyCommand
              command={command}
              label="Copy approve command"
              variant={first ? "secondary" : "primary"}
              block
            />
          </div>
        </div>
      )}
    </article>
  );
}
