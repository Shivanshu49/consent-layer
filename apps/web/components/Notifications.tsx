"use client";

import { useEffect, useState } from "react";
import { ApiError } from "../lib/api";
import { iosOutsideHomeScreen } from "../lib/device";
import {
  pushServerKey,
  pushSubscribed,
  subscribeToPush,
} from "../lib/phone-actions";
import { Button } from "./Button";
import styles from "./Notifications.module.css";

const OFF = "Notifications are off for this phone.";
const ON = "Notifications are on for this phone.";
const BLOCKED =
  "Notifications are blocked for this site. Allow them in your browser's settings, then reload.";
const IOS =
  "To get notifications on iPhone, add Consent Layer to your Home Screen and open it from there.";
const UNSUPPORTED =
  "This browser can't get notifications. Use Chrome or Firefox on Android, or Safari on iPhone from the Home Screen.";

type State =
  | { kind: "checking" }
  | { kind: "unsupported"; text: string }
  | { kind: "off" }
  | { kind: "pending" }
  | { kind: "on" }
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

const failure = (err: unknown): State => ({
  kind: "failed",
  text:
    err instanceof ApiError
      ? err.reason
      : `This browser couldn't turn on notifications (${err instanceof Error ? err.name : "error"}). Reload the page to try again.`,
});

/** The phone's notifications switch: on in one tap, off in the browser's settings. */
export function Notifications() {
  const [state, setState] = useState<State>({ kind: "checking" });

  useEffect(() => {
    let live = true;
    current()
      .catch(failure)
      .then((next) => live && setState(next))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  const press = () => {
    setState({ kind: "pending" });
    turnOn().catch(failure).then(setState, setState);
  };

  const text =
    state.kind === "unsupported"
      ? state.text
      : state.kind === "on"
        ? ON
        : state.kind === "blocked"
          ? BLOCKED
          : state.kind === "checking"
            ? ""
            : OFF;
  const canTurnOn = ["off", "pending", "failed"].includes(state.kind);

  return (
    <section aria-labelledby="notifications" className={styles.box}>
      <h2 id="notifications">Notifications</h2>
      <p role="status">{text}</p>
      {state.kind === "failed" && (
        <p role="alert" className={styles.alert}>
          {state.text}
        </p>
      )}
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
    </section>
  );
}
