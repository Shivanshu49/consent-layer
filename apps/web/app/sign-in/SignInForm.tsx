"use client";

import { command } from "../../lib/command";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button } from "../../components/Button";
import { SessionSchema, api, reasonOf } from "../../lib/api";
import {
  errorDetail,
  passkeyError,
  signInWithPasskey,
} from "../../lib/passkey";
import * as z from "zod/mini";
import styles from "../auth.module.css";

const SSO_FAILED =
  "The sign-in with your organisation's login did not work. Try again. If it goes on, ask the person who runs Consent Layer to look at its log.";
const SSO_UNKNOWN =
  "Nobody in this team has the account that you used. Ask the owner of the team to add you with the email address of that account.";
const ProviderSchema = z.object({ name: z.nullable(z.string()) });
/** Never `javascript:` or another scheme. */
const StartedSchema = z.object({
  url: z.string().check(z.regex(/^https?:\/\//)),
});

export function SignInForm() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState("");
  const [notice, setNotice] = useState("");
  const [checking, setChecking] = useState(false);
  const [wrong, setWrong] = useState("");
  /** What your organisation calls its login, if it has one. */
  const [provider, setProvider] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);

  // Back from Sign out or from your provider: say so once, and keep the address plain.
  useEffect(() => {
    const search = new URLSearchParams(window.location.search);
    if (search.has("signed-out")) setNotice("Signed out.");
    const sso = search.get("sso");
    if (sso) setError(sso === "unknown" ? SSO_UNKNOWN : SSO_FAILED);
    if (window.location.search)
      window.history.replaceState(null, "", "/sign-in");
  }, []);

  useEffect(() => {
    api("GET", "/auth/sso", ProviderSchema).then(
      ({ name }) => setProvider(name),
      () => undefined,
    );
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

  async function signInWithProvider() {
    setLeaving(true);
    setError("");
    setDetail("");
    try {
      const { url } = await api("POST", "/auth/sso/start", StartedSchema, {});
      // Stays pending until the provider's page opens.
      window.location.assign(url);
    } catch (err) {
      setError(reasonOf(err));
      setLeaving(false);
    }
  }

  async function signInWithPassword(form: HTMLFormElement) {
    if (checking) return;
    const field = (name: string) =>
      (form.elements.namedItem(name) as HTMLInputElement).value;
    setChecking(true);
    setWrong("");
    try {
      await api(
        "POST",
        "/auth/password/sign-in",
        z.object({ ok: z.literal(true) }),
        {
          password: field("password").trim(),
          code: field("code").replace(/\s/g, ""),
        },
      );
      router.replace("/");
    } catch (err) {
      setWrong(reasonOf(err));
      setChecking(false);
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
        {provider && (
          <Button
            block
            variant="secondary"
            pending={leaving}
            pendingLabel={`Opening ${provider}…`}
            onClick={() => void signInWithProvider()}
          >
            Sign in with {provider}
          </Button>
        )}
        <p role="alert" className={`${styles.error} enter`}>
          {error}
        </p>
        {detail && <p className={styles.detail}>{detail}</p>}
      </div>
      <details className={styles.other}>
        <summary>Use a password instead</summary>
        {/* `post`: without JavaScript, a form would put the password into the address. */}
        <form
          method="post"
          className={styles.stack}
          onSubmit={(e) => {
            e.preventDefault();
            void signInWithPassword(e.currentTarget);
          }}
        >
          <p className={styles.lead}>
            Set it with <code>{command("enroll --password")}</code>. You also
            need the code from your authenticator app.
          </p>
          <label className={styles.field}>
            Password
            <input
              name="password"
              type="password"
              required
              autoComplete="current-password"
            />
          </label>
          <label className={styles.field}>
            Code
            <input
              name="code"
              required
              inputMode="numeric"
              autoComplete="one-time-code"
            />
          </label>
          <Button
            block
            type="submit"
            variant="secondary"
            pending={checking}
            pendingLabel="Signing in…"
          >
            Sign in with the password
          </Button>
          <p role="alert" className={`${styles.error} enter`}>
            {wrong}
          </p>
        </form>
      </details>
      <p className={styles.hint}>
        No passkey yet? Run <code>{command("enroll")}</code> in your terminal
        and open the link it shows. On a phone:{" "}
        <Link href="/pair">Pair this phone</Link>.
      </p>
    </>
  );
}
