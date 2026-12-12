"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";
import * as z from "zod/mini";
import { ApiError, SessionSchema, api } from "../lib/api";
import {
  checkWaitingNotifications,
  confirmPendingKey,
} from "../lib/phone-actions";
import styles from "./AppShell.module.css";
import { Button } from "./Button";
import { KillSwitchBar } from "./KillSwitchBar";
import { Mark } from "./SignedOut";

const PAGES = [
  ["/", "Inbox"],
  ["/timeline", "Timeline"],
] as const;

/**
 * Every signed-in page: the name, the kill switch and Sign out on top. Without a session it sends
 * you to sign in. The API decides what a session may do; this only keeps the screens tidy.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const [signedIn, setSignedIn] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api("GET", "/auth/get-session", SessionSchema).then(
      (session) => {
        if (!session) return router.replace("/sign-in");
        setSignedIn(true);
        // A pairing confirmed since (signed in with its passkey): its key replaces the old one.
        void confirmPendingKey()
          .catch(() => false)
          .then(checkWaitingNotifications);
      },
      // Can't check: show the page; the kill switch bar says what is wrong.
      () => setSignedIn(true),
    );
  }, [router]);

  useEffect(() => {
    if (!signedIn) return;
    const onVisible = () => {
      if (document.visibilityState === "visible")
        void checkWaitingNotifications();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [signedIn]);

  async function signOut() {
    setSigningOut(true);
    setError("");
    try {
      await api("POST", "/auth/sign-out", z.looseObject({}));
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
            <KillSwitchBar />
          ) : (
            <div className={styles.skeleton} aria-hidden="true" />
          )}
        </div>
        {signedIn && (
          // After the kill switch in the page order, so Stop everything stays the second Tab stop.
          <nav aria-label="Pages" className={styles.nav}>
            {PAGES.map(([href, name]) => (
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
      </header>
      <main id="main" tabIndex={-1} className={styles.main}>
        {signedIn ? (
          children
        ) : (
          <div className={styles.mainSkeleton} aria-hidden="true" />
        )}
      </main>
    </>
  );
}
