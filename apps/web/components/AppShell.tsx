"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { type ReactNode, createContext, useEffect, useState } from "react";
import { ApiError, SessionSchema, api, reasonOf } from "../lib/api";
import {
  checkWaitingNotifications,
  confirmPendingKey,
} from "../lib/phone-actions";
import { deviceKey } from "../lib/device";
import { signOut as endSession } from "../lib/passkey";
import { TeamSchema } from "../lib/team";
import { acceptAuditLog, auditHeadKept } from "../lib/audit-head";
import styles from "./AppShell.module.css";
import { Button } from "./Button";
import { KillSwitchBar } from "./KillSwitchBar";
import { Mark } from "./SignedOut";

/** Where the owner can confirm changes. The API enforces the rule on every change. */
export type Display = "phone" | "other-device" | "terminal" | "checking";
export const DisplayContext = createContext<Display>("checking");

const PAGES = [
  ["/", "Inbox"],
  ["/timeline", "Timeline"],
  ["/rules", "Rules"],
] as const;
/** Only if you have a team. */
const TEAM = ["/team", "Team"] as const;

/**
 * Every signed-in page: the name, the kill switch and Sign out on top. Without a session it sends
 * you to sign in. The API decides what a session may do; this only keeps the screens tidy.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const [signedIn, setSignedIn] = useState(false);
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [required, setRequired] = useState<boolean | null>(null);
  // Removing the last phone does not clear its browser's IndexedDB.
  const display: Display =
    required === false
      ? "terminal"
      : hasKey
        ? "phone"
        : required && hasKey === false
          ? "other-device"
          : "checking";
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState("");
  const [otherLog, setOtherLog] = useState(false);
  const [team, setTeam] = useState(false);

  useEffect(() => {
    api("GET", "/auth/get-session", SessionSchema).then(
      (session) => {
        if (!session) return router.replace("/sign-in");
        setSignedIn(true);
      },
      // Can't check: show the page; the kill switch bar says what is wrong.
      () => setSignedIn(true),
    );
  }, [router]);

  useEffect(() => {
    if (!signedIn) return;
    api("GET", "/team", TeamSchema).then(
      ({ name }) => setTeam(name !== null),
      () => undefined,
    );
    // Check on either path into the app, after promoting any newly paired key.
    void confirmPendingKey()
      .catch(() => false)
      .then(async () => {
        setHasKey(Boolean(await deviceKey()));
        await checkWaitingNotifications();
      });
    // No answer: the next check tells. The kill switch bar says that the API does not answer.
    const checkLog = () =>
      auditHeadKept().then(
        (kept) => setOtherLog(!kept),
        () => undefined,
      );
    void checkLog();
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      void checkWaitingNotifications();
      void checkLog();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [signedIn]);

  async function signOut() {
    setSigningOut(true);
    setError("");
    try {
      await endSession();
      router.replace("/sign-in?signed-out");
    } catch (err) {
      setError(
        `Couldn't sign out. ${err instanceof ApiError ? err.reason : "Try again."}`,
      );
      setSigningOut(false);
    }
  }

  return (
    <>
      {/* The first Tab stop: past the top bar, straight to the page. */}
      <a href="#main" className={styles.skip}>
        Skip to main content
      </a>
      <header className={styles.header}>
        <p className={styles.brand}>
          <Mark className={styles.mark} />
          Consent Layer
        </p>
        <div className={styles.barArea}>
          {signedIn ? (
            <KillSwitchBar display={display} onPairing={setRequired} />
          ) : (
            <div className={styles.skeleton} aria-hidden="true" />
          )}
        </div>
        {signedIn && (
          // After the kill switch in the page order, so Stop everything stays the second Tab stop.
          <nav aria-label="Pages" className={styles.nav}>
            {(team ? [...PAGES, TEAM] : PAGES).map(([href, name]) => (
              <Link
                key={href}
                href={href}
                className={styles.page}
                aria-current={path === href ? "page" : undefined}
              >
                {name}
              </Link>
            ))}
          </nav>
        )}
        {signedIn && (
          <Button
            variant="quiet"
            className={styles.signOut}
            pending={signingOut}
            pendingLabel="Signing out…"
            onClick={() => void signOut()}
          >
            Sign out
          </Button>
        )}
        <p role="alert" className={`${styles.alert} enter`}>
          {error}
        </p>
        {otherLog && (
          <div role="alert" className={`${styles.alert} ${styles.log} enter`}>
            <p>
              The audit log is not the one that this device saw before: events
              are missing, or somebody changed them. If you restored a backup or
              deleted your data, use this log from now on. If not, leave the
              database as it is and check who else can reach it.
            </p>
            <Button
              variant="secondary"
              onClick={() =>
                void acceptAuditLog().then(
                  () => setOtherLog(false),
                  (err: unknown) => setError(reasonOf(err)),
                )
              }
            >
              Use this log
            </Button>
          </div>
        )}
      </header>
      <main id="main" tabIndex={-1} className={styles.main}>
        {signedIn ? (
          <DisplayContext value={display}>{children}</DisplayContext>
        ) : (
          <div className={styles.mainSkeleton} aria-hidden="true" />
        )}
      </main>
    </>
  );
}
