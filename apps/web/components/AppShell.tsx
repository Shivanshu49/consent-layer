"use client";

import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";
import * as z from "zod/mini";
import { ApiError, SessionSchema, api } from "../lib/api";
import styles from "./AppShell.module.css";
import { Button } from "./Button";
import { KillSwitchBar } from "./KillSwitchBar";
import { Mark } from "./SignedOut";

/**
 * Every signed-in page: the name, the kill switch and Sign out on top. Without a session it sends
 * you to sign in. The API decides what a session may do; this only keeps the screens tidy.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [signedIn, setSignedIn] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api("GET", "/auth/get-session", SessionSchema).then(
      (session) => (session ? setSignedIn(true) : router.replace("/sign-in")),
      // Can't check: show the page; the kill switch bar says what is wrong.
      () => setSignedIn(true),
    );
  }, [router]);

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
