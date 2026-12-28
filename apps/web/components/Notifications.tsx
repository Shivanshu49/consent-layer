"use client";

import { type RefObject, useEffect, useRef, useState } from "react";
import { ApiError, reasonOf } from "../lib/api";
import { iosOutsideHomeScreen } from "../lib/device";
import {
  pushServerKey,
  pushSubscribed,
  subscribeToPush,
  unsubscribeFromPush,
} from "../lib/phone-actions";
import { Button } from "./Button";
import { StatusIcon } from "./StatusIcon";
import styles from "./Notifications.module.css";

const OFF = "Notifications are off for this phone.";
const ON = "Notifications on";
const BLOCKED =
  "Notifications are blocked for this site. Allow them in your browser's settings, then reload.";
const IOS =
  "To get notifications on iPhone, add Consent Layer to your Home Screen and open it from there.";
const UNSUPPORTED =
  "This browser can't get notifications. Use Chrome or Firefox on Android, or Safari on iPhone from the Home Screen.";

export type State =
  | { kind: "checking" }
  | { kind: "unsupported"; text: string }
  | { kind: "off" }
  | { kind: "pending" }
  | { kind: "on"; error?: string; pending?: boolean }
  | { kind: "blocked" }
  | { kind: "failed"; text: string };

async function current(): Promise<State> {
  if (iosOutsideHomeScreen()) return { kind: "unsupported", text: IOS };
  if (
    !("serviceWorker" in navigator) ||
    typeof PushManager === "undefined" ||
    typeof Notification === "undefined"
  )
    return { kind: "unsupported", text: UNSUPPORTED };
  if (Notification.permission === "denied") return { kind: "blocked" };
  if (Notification.permission === "granted") {
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    // On only if the API still has it too (a check that fails is a failure, never on).
    if (subscription && (await pushSubscribed(subscription.endpoint)))
      return { kind: "on" };
  }
  return { kind: "off" };
}

/** Asks, registers the worker, subscribes on the API's key and gives the API the endpoint. */
async function turnOn(): Promise<State> {
  // First, while the tap still counts: iOS asks only from a gesture.
  const permission = await Notification.requestPermission();
  if (permission === "denied") return { kind: "blocked" };
  if (permission !== "granted") return { kind: "off" };
  await navigator.serviceWorker.register("/sw.js");
  const registration = await navigator.serviceWorker.ready;
  // One the API no longer has may be dead at the push service (410): start afresh.
  await (await registration.pushManager.getSubscription())?.unsubscribe();
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: await pushServerKey(),
  });
  try {
    await subscribeToPush(subscription.endpoint);
  } catch (err) {
    // Not kept by the API, so not kept here: the switch stays off.
    await subscription.unsubscribe().catch(() => undefined);
    throw err;
  }
  return { kind: "on" };
}

/** The API first: if it fails, this phone still gets its notifications, and the page says so. */
async function turnOff(): Promise<State> {
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (subscription) {
    await unsubscribeFromPush(subscription.endpoint);
    await subscription.unsubscribe().catch(() => undefined);
  }
  return { kind: "off" };
}

const failure = (err: unknown): State => ({
  kind: "failed",
  text:
    err instanceof ApiError
      ? err.reason
      : `This browser couldn't turn on notifications (${err instanceof Error ? err.name : "error"}). Reload the page to try again.`,
});

export interface NotificationsSwitch {
  state: State;
  turnOn: () => void;
  turnOff: () => void;
  /** Set by a tap; whoever renders the result takes the focus once, then clears it. */
  tapped: RefObject<boolean>;
}

/**
 * The phone's notifications switch (on or off in one tap), checked once
 * `enabled` (a paired phone). One state for the two places that show it.
 */
export function useNotifications(enabled: boolean): NotificationsSwitch {
  const [state, setState] = useState<State>({ kind: "checking" });
  const tapped = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    current()
      .catch(failure)
      .then((next) => live && setState(next))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [enabled]);

  const press = () => {
    tapped.current = true;
    setState({ kind: "pending" });
    turnOn().catch(failure).then(setState, setState);
  };
  const off = () => {
    tapped.current = true;
    setState({ kind: "on", pending: true });
    turnOff().then(setState, (err: unknown) =>
      setState({
        kind: "on",
        error: `Couldn't turn them off. ${reasonOf(err)}`,
      }),
    );
  };
  return { state, turnOn: press, turnOff: off, tapped };
}

/**
 * At the top of the inbox while notifications are not on: what is wrong, compact, with the button
 * when a tap can fix it. Nothing while checking or once on.
 */
export function NotificationsPrompt({
  notifications: { state, turnOn: press, tapped },
}: {
  notifications: NotificationsSwitch;
}) {
  const textRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    // A tap that ends with its button gone (blocked, or turned off): the focus goes to the text.
    if (!tapped.current || !["blocked", "off"].includes(state.kind)) return;
    tapped.current = false;
    if (document.activeElement === document.body) textRef.current?.focus();
  }, [state.kind, tapped]);

  if (state.kind === "checking" || state.kind === "on") return null;
  const text =
    state.kind === "unsupported"
      ? state.text
      : state.kind === "blocked"
        ? BLOCKED
        : OFF;
  const canTurnOn = ["off", "pending", "failed"].includes(state.kind);
  return (
    <section aria-label="Notifications" className={styles.prompt}>
      <p ref={textRef} tabIndex={-1} className={styles.text}>
        {text}
      </p>
      {canTurnOn && (
        <Button
          variant="secondary"
          pending={state.kind === "pending"}
          pendingLabel="Turning on…"
          onClick={press}
        >
          Turn on notifications
        </Button>
      )}
      {state.kind === "failed" && (
        <p role="alert" className={styles.alert}>
          {state.text}
        </p>
      )}
    </section>
  );
}

/** Below the list once the API confirms this phone's subscription: one small line. */
export function NotificationsOn({
  notifications: { state, turnOff: press, tapped },
}: {
  notifications: NotificationsSwitch;
}) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    // Turned on by a tap: the prompt (and its button) went, so the focus comes here.
    if (tapped.current && state.kind === "on" && !state.pending) {
      tapped.current = false;
      ref.current?.focus();
    }
  }, [state, tapped]);

  if (state.kind !== "on") return null;
  return (
    <div className={styles.on}>
      <p ref={ref} tabIndex={-1} className={styles.status}>
        <StatusIcon status="done" className={styles.icon} />
        {ON}
      </p>
      <Button
        variant="quiet"
        pending={state.pending}
        pendingLabel="Turning off…"
        onClick={press}
      >
        Turn off notifications
      </Button>
      {state.error && (
        <p role="alert" className={styles.alert}>
          {state.error}
        </p>
      )}
    </div>
  );
}
