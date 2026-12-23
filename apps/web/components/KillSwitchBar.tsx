"use client";

import { command } from "../lib/command";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  ApiError,
  KillSwitchResultSchema,
  KillSwitchStatusSchema,
  api,
} from "../lib/api";
import { KILL_SWITCH_CHANGED, type KillSwitchChange } from "../lib/use-polling";
import { type Prepared, passkeyError, runPrepared } from "../lib/passkey";
import { prepareChange } from "../lib/phone-actions";
import type { Display } from "./AppShell";
import { Button } from "./Button";
import { CopyCommand } from "./CopyCommand";
import styles from "./KillSwitchBar.module.css";
import { LiveRegion } from "./LiveRegion";

const POLL_MS = 5_000;
const tapFailed = () => (
  <>
    Couldn&apos;t turn the kill switch on. Try again, or run{" "}
    <code>{command("kill-switch on")}</code> in your terminal.
  </>
);
const sessionEnded = () => (
  <>
    Your session ended. Run <code>{command("kill-switch on")}</code> in your
    terminal, then sign in again.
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
 * OFF needs the paired phone or, before pairing, the terminal.
 */
export function KillSwitchBar({
  display,
  onPairing,
}: {
  display: Display;
  onPairing: (required: boolean) => void;
}) {
  const prepared = useRef<Prepared | null>(null);
  const [view, setView] = useState<View>({ kind: "checking" });
  const [pending, setPending] = useState(false);
  const [alert, setAlert] = useState<ReactNode>(null);
  const [announcement, setAnnouncement] = useState("");
  const current = useRef<View>(view);
  const pendingRef = useRef(false);
  // Taps finished so far. A check sent before the last one finished may have read the API before
  // that tap reached it, so its answer is ignored.
  const taps = useRef(0);
  const barRef = useRef<HTMLElement>(null);
  const statusRef = useRef<HTMLSpanElement>(null);
  const focusStatus = useRef(false);

  const show = (next: View) => {
    current.current = next;
    setView(next);
  };
  // Every page's poll reads again at once. Not for the first check: the pages load anyway.
  const changed = (on: boolean) =>
    window.dispatchEvent(
      new CustomEvent<KillSwitchChange>(KILL_SWITCH_CHANGED, {
        detail: { on },
      }),
    );

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let stopped = false;
    const check = async () => {
      if (running || stopped) return;
      running = true;
      clearTimeout(timer);
      const sentAfter = taps.current;
      // A tap on its way, or one finished since this check was sent, decides what the bar shows.
      const outdated = () => pendingRef.current || taps.current !== sentAfter;
      try {
        const { kill_switch, phone_required } = await api(
          "GET",
          "/kill-switch",
          KillSwitchStatusSchema,
        );
        if (!stopped) onPairing(phone_required ?? false);
        const before = current.current.kind;
        // ON keeps the tap's counts.
        if (!outdated() && !(before === "on" && kill_switch)) {
          // Turning on removes Stop everything: if it had focus, the status text gets it (and
          // is read out then, so no announcement as well).
          if (kill_switch && barRef.current?.contains(document.activeElement))
            focusStatus.current = true;
          else if (before === "on" || before === "off")
            setAnnouncement(
              `The kill switch is now ${kill_switch ? "on" : "off"}.`,
            );
          show(kill_switch ? { kind: "on" } : { kind: "off" });
          if (before !== "checking" && before !== (kill_switch ? "on" : "off"))
            changed(kill_switch);
        }
      } catch (err) {
        if (!outdated())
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

  // After a tap, or a check that removed the focused button, focus goes to the status text.
  useEffect(() => {
    if (view.kind !== "on") prepared.current = null;
    if (!focusStatus.current) return;
    focusStatus.current = false;
    if (view.kind === "on") statusRef.current?.focus();
    else barRef.current?.querySelector("button")?.focus();
  }, [view]);

  async function setSwitch(on: boolean) {
    // Two clicks in one task both run before React re-renders the button as pending.
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setAlert(null);
    setAnnouncement("");
    try {
      if (!on) {
        await runPrepared(prepared, () =>
          prepareChange({ op: "kill_switch_off", target: "kill-switch" }),
        );
        focusStatus.current = true;
        show({ kind: "off" });
        setAnnouncement("The kill switch is now off.");
        changed(false);
        return;
      }
      const result = await api("POST", "/kill-switch", KillSwitchResultSchema, {
        on: true,
      });
      focusStatus.current = result.kill_switch;
      show(
        result.kill_switch
          ? { kind: "on", cancelled: result.cancelled, failed: result.failed }
          : { kind: "off" },
      );
      // Even if it was on already: the tap may have cancelled what arrived since.
      changed(result.kill_switch);
    } catch (err) {
      setAlert(
        !on
          ? passkeyError(err)
          : err instanceof ApiError &&
              err.status === 401 &&
              err.code !== "FORWARDER_MISMATCH"
            ? sessionEnded()
            : tapFailed(),
      );
    } finally {
      taps.current += 1;
      pendingRef.current = false;
      setPending(false);
    }
  }

  // Stop everything is there while the first check runs too (turning on only tightens), in the
  // same place in the tree, so a button with focus keeps it when the check answers.
  return (
    <section
      ref={barRef}
      aria-label="Kill switch"
      aria-busy={view.kind === "checking" || undefined}
      className={`${styles.bar} ${view.kind === "on" ? styles.on : view.kind === "unknown" ? "" : styles.compact}`}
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
          {display === "phone" ? (
            <>
              <p className={styles.note}>
                Agents can act again after you confirm. Cancelled actions stay
                cancelled.
              </p>
              <Button
                variant="secondary"
                pending={pending}
                pendingLabel="Waiting for your passkey…"
                onClick={() => void setSwitch(false)}
              >
                Turn off kill switch
              </Button>
            </>
          ) : display === "other-device" ? (
            <p className={styles.note}>Turn it off on your paired phone.</p>
          ) : display === "terminal" ? (
            <>
              <p className={styles.note}>
                Agents can't run anything. To turn it off, run this in your
                terminal:
              </p>
              <div className={styles.command}>
                <code>{command("kill-switch off")}</code>
                <CopyCommand command={command("kill-switch off")} />
              </div>
            </>
          ) : (
            <p className={styles.note}>Checking for a paired phone…</p>
          )}
        </div>
      ) : (
        <>
          {view.kind === "checking" ? (
            <div key="checking" className={styles.skeleton}>
              <p className="sr-only">Checking the kill switch…</p>
            </div>
          ) : (
            <div key={view.kind} className={`${styles.state} enter`}>
              <p className={styles.status}>
                <Icon kind={view.kind} />
                <strong>
                  {view.kind === "off"
                    ? "Kill switch off"
                    : "Kill switch: couldn't check"}
                </strong>
              </p>
              <p
                className={`${styles.note} ${view.kind === "off" ? styles.offNote : ""}`}
              >
                {view.kind === "off"
                  ? "Stop everything blocks every agent action and cancels what is waiting."
                  : view.reason}
              </p>
            </div>
          )}
          <Button
            variant="danger"
            className={styles.stop}
            icon={<Icon kind="stop" />}
            pending={pending}
            pendingLabel="Stopping…"
            onClick={() => void setSwitch(true)}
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
