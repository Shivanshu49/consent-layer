"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  ApiError,
  KillSwitchResultSchema,
  KillSwitchStatusSchema,
  api,
} from "../lib/api";
import { Button } from "./Button";
import styles from "./KillSwitchBar.module.css";
import { LiveRegion } from "./LiveRegion";

const POLL_MS = 5_000;
const OFF_COMMAND = "pnpm consent:kill-switch off";
const ON_COMMAND = <code>pnpm consent:kill-switch on</code>;
const TAP_FAILED = (
  <>
    Couldn&apos;t turn the kill switch on. Try again, or run {ON_COMMAND} in
    your terminal.
  </>
);
const SESSION_ENDED = (
  <>
    Your session ended. Run {ON_COMMAND} in your terminal, then sign in again.
  </>
);

type View =
  | { kind: "checking" }
  | { kind: "off" }
  | { kind: "on"; cancelled?: number; failed?: number }
  | { kind: "unknown"; reason: string };

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

/** What the tap did: shown only from the API's 2xx, never guessed. */
function summary(view: Extract<View, { kind: "on" }>): string {
  if (view.cancelled === undefined || view.failed === undefined) return "";
  const parts = [];
  if (view.cancelled > 0)
    parts.push(
      plural(view.cancelled, "held action cancelled", "held actions cancelled"),
    );
  if (view.failed > 0)
    parts.push(
      plural(view.failed, "due action stopped", "due actions stopped"),
    );
  if (parts.length === 0) parts.push("Nothing was waiting");
  return parts.map((p) => ` · ${p}`).join("");
}

const Icon = ({ kind }: { kind: "off" | "on" | "unknown" | "stop" }) => (
  <svg
    className={`${styles.icon} ${kind === "off" ? styles.offIcon : kind === "on" ? styles.onIcon : ""}`}
    viewBox="0 0 20 20"
    aria-hidden="true"
  >
    {kind === "off" && (
      <circle
        cx="10"
        cy="10"
        r="7"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
      />
    )}
    {kind === "on" && (
      <path
        d="M6.7 2h6.6L18 6.7v6.6L13.3 18H6.7L2 13.3V6.7z"
        fill="currentColor"
      />
    )}
    {kind === "stop" && (
      <rect x="4" y="4" width="12" height="12" rx="2" fill="currentColor" />
    )}
    {kind === "unknown" && (
      <>
        <path
          d="M10 2.5 18 17H2z"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        />
        <path
          d="M10 8v4M10 14.2v.3"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </>
    )}
  </svg>
);

/**
 * The kill switch, at the top of every signed-in page. ON takes one tap (it only ever tightens);
 * OFF is never a button here: it needs the trusted display, so the bar shows the command.
 */
export function KillSwitchBar() {
  const [view, setView] = useState<View>({ kind: "checking" });
  const [pending, setPending] = useState(false);
  const [alert, setAlert] = useState<ReactNode>(null);
  const [announcement, setAnnouncement] = useState("");
  const [copied, setCopied] = useState("");
  const current = useRef<View>(view);
  const pendingRef = useRef(false);
  const statusRef = useRef<HTMLSpanElement>(null);
  const focusStatus = useRef(false);

  const show = (next: View) => {
    current.current = next;
    setView(next);
  };

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let stopped = false;
    const check = async () => {
      if (running || stopped) return;
      running = true;
      clearTimeout(timer);
      try {
        const { kill_switch } = await api(
          "GET",
          "/kill-switch",
          KillSwitchStatusSchema,
        );
        const before = current.current.kind;
        // A tap on its way decides what the bar shows; ON keeps the tap's counts.
        if (!pendingRef.current && !(before === "on" && kill_switch)) {
          if (before === "on" || before === "off")
            setAnnouncement(
              `The kill switch is now ${kill_switch ? "on" : "off"}.`,
            );
          show(kill_switch ? { kind: "on" } : { kind: "off" });
        }
      } catch (err) {
        if (!pendingRef.current)
          show({
            kind: "unknown",
            reason:
              err instanceof ApiError
                ? err.reason
                : "Reload the page to try again.",
          });
      } finally {
        running = false;
      }
      if (!stopped && document.visibilityState === "visible")
        timer = setTimeout(() => void check(), POLL_MS);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    void check();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // After a tap, focus goes to what the tap did, so it is read out.
  useEffect(() => {
    if (focusStatus.current && view.kind === "on") {
      focusStatus.current = false;
      statusRef.current?.focus();
    }
  }, [view]);

  async function stopEverything() {
    pendingRef.current = true;
    setPending(true);
    setAlert(null);
    setAnnouncement("");
    try {
      const result = await api("POST", "/kill-switch", KillSwitchResultSchema, {
        on: true,
      });
      focusStatus.current = result.kill_switch;
      show(
        result.kill_switch
          ? { kind: "on", cancelled: result.cancelled, failed: result.failed }
          : { kind: "off" },
      );
    } catch (err) {
      setAlert(
        err instanceof ApiError &&
          err.status === 401 &&
          err.code !== "FORWARDER_MISMATCH"
          ? SESSION_ENDED
          : TAP_FAILED,
      );
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(OFF_COMMAND);
      setCopied("Copied");
    } catch {
      setCopied("Couldn't copy: select the command");
    }
  }

  if (view.kind === "checking")
    return (
      <section aria-label="Kill switch" aria-busy="true" className={styles.bar}>
        <div className={styles.skeleton} aria-hidden="true" />
        <p className="sr-only">Checking the kill switch…</p>
      </section>
    );

  return (
    <section
      aria-label="Kill switch"
      className={`${styles.bar} ${view.kind === "on" ? styles.on : ""}`}
    >
      {view.kind === "on" ? (
        <div key="on" className={`${styles.state} enter`}>
          <p className={styles.status}>
            <Icon kind="on" />
            <span ref={statusRef} tabIndex={-1}>
              <strong>Kill switch on</strong>
              {summary(view)}
            </span>
          </p>
          <p className={styles.note}>
            Agents can't run anything. To turn it off, run this in your
            terminal:
          </p>
          <div className={styles.command}>
            <code>{OFF_COMMAND}</code>
            <Button variant="secondary" onClick={() => void copy()}>
              {copied || "Copy command"}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div key={view.kind} className={`${styles.state} enter`}>
            <p className={styles.status}>
              <Icon kind={view.kind} />
              <strong>
                {view.kind === "off"
                  ? "Kill switch off"
                  : "Kill switch: couldn't check"}
              </strong>
            </p>
            <p className={styles.note}>
              {view.kind === "off"
                ? "Stop everything blocks every agent action and cancels what is waiting."
                : view.reason}
            </p>
          </div>
          <Button
            variant="danger"
            icon={<Icon kind="stop" />}
            pending={pending}
            pendingLabel="Stopping…"
            onClick={() => void stopEverything()}
          >
            Stop everything
          </Button>
        </>
      )}
      <p role="alert" className={`${styles.alert} enter`}>
        {alert}
      </p>
      <LiveRegion message={announcement} />
    </section>
  );
}
