"use client";

import { command } from "../../lib/command";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button } from "../../components/Button";
import { SessionSchema, api } from "../../lib/api";
import {
  errorDetail,
  passkeyError,
  signInWithPasskey,
} from "../../lib/passkey";
import styles from "../auth.module.css";

export function SignInForm() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState("");
  const [notice, setNotice] = useState("");

  // Back from Sign out: say so once, and keep the address plain.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("signed-out")) {
      setNotice("Signed out.");
      window.history.replaceState(null, "", "/sign-in");
    }
  }, []);

  // Signed in already: straight to the app. Any failure here just leaves the button.
  useEffect(() => {
    api("GET", "/auth/get-session", SessionSchema).then(
      (session) => session && router.replace("/"),
      () => undefined,
    );
  }, [router]);

  async function signIn() {
    setPending(true);
    setError("");
    setDetail("");
    try {
      await signInWithPasskey();
      // Stays pending until the app opens: success is the next page, never a message here.
      router.replace("/");
    } catch (err) {
      setError(passkeyError(err, "sign-in"));
      setDetail(errorDetail(err));
      setPending(false);
    }
  }

  return (
    <>
      <p role="status" className={styles.notice}>
        {notice}
      </p>
      <div className={styles.stack}>
        <h1>Sign in</h1>
        <p className={styles.lead}>
          Use the passkey you added with <code>{command("enroll")}</code>.
        </p>
      </div>
      <div className={styles.stack}>
        <Button
          block
          pending={pending}
          pendingLabel="Waiting for your passkey…"
          onClick={() => void signIn()}
        >
          Sign in with a passkey
        </Button>
        <p role="alert" className={`${styles.error} enter`}>
          {error}
        </p>
        {detail && <p className={styles.detail}>{detail}</p>}
      </div>
      <p className={styles.hint}>
        No passkey yet? Run <code>{command("enroll")}</code> in your terminal
        and open the link it shows. On a phone:{" "}
        <Link href="/pair">Pair this phone</Link>.
      </p>
    </>
  );
}
