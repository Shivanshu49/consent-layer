"use client";

import { command } from "../../lib/command";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import * as z from "zod/mini";
import { Button, buttonClass } from "../../components/Button";
import { ApiError, api } from "../../lib/api";
import { addPasskey, errorDetail, passkeyError } from "../../lib/passkey";
import styles from "../auth.module.css";

type State =
  | "loading"
  | "missing"
  | "incomplete"
  | "ready"
  | "pending"
  | "used"
  | "phone"
  | "done";

const CODE = /^[A-Za-z0-9_-]{43}$/;
const Redeemed = z.object({ handle: z.string(), expires_at: z.string() });

// The code is kept in memory only: once the page has loaded the address bar and this tab's
// history show just /enroll (the browser's global history can keep the full link). A link pasted
// into an open tab changes only the hash (no reload), so it is read again then. Without a hash,
// the last one read stands (React runs effects twice in development).
let link: { code: string | null; present: boolean } | undefined;
function takeCode() {
  const hash = window.location.hash.slice(1);
  if (hash || !link) {
    link = { code: CODE.test(hash) ? hash : null, present: hash !== "" };
    if (window.location.hash || window.location.search)
      window.history.replaceState(null, "", "/enroll");
  }
  return link;
}

export function EnrollForm() {
  const [state, setState] = useState<State>("loading");
  const [error, setError] = useState("");
  const [detail, setDetail] = useState("");
  const handle = useRef<string | null>(null);
  const focusTarget = useRef<HTMLHeadingElement & HTMLParagraphElement>(null);

  useEffect(() => {
    const read = () => {
      const { code, present } = takeCode();
      handle.current = null;
      setError("");
      setDetail("");
      setState(code ? "ready" : present ? "incomplete" : "missing");
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);

  // The button is gone in these states: move focus to what replaced it, so it is read out.
  useEffect(() => {
    if (state === "done" || state === "used" || state === "phone")
      focusTarget.current?.focus();
  }, [state]);

  /** The code itself, or the whole link: neither gets into the browser's history this way. */
  function paste(form: HTMLFormElement) {
    const { value } = form.elements.namedItem("code") as HTMLInputElement;
    const text = value.trim();
    const code = text.slice(text.indexOf("#") + 1);
    if (!CODE.test(code)) {
      setError(
        "This is not a whole code. Copy the link from your terminal again.",
      );
      return;
    }
    link = { code, present: true };
    void add();
  }

  async function add() {
    const code = link?.code;
    if (!code) return;
    setState("pending");
    setError("");
    setDetail("");
    try {
      // The code is spent here, on the press, never on load: a preview or a second tab that
      // opened the link and did nothing leaves it usable. The handle covers retries.
      handle.current ??= (
        await api("POST", "/enrollments/redeem", Redeemed, { code })
      ).handle;
      await addPasskey(handle.current);
      setState("done");
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 401 &&
        err.code !== "FORWARDER_MISMATCH"
      )
        setState("used");
      // A phone's link: nothing was spent, and only the phone can use it.
      else if (err instanceof ApiError && err.code === "PHONE_LINK") {
        setError(err.reason);
        setState("phone");
      } else {
        setError(passkeyError(err));
        setDetail(errorDetail(err));
        setState("ready");
      }
    }
  }

  if (state === "done")
    return (
      <div className={`${styles.done} enter`}>
        <div className={styles.added}>
          <svg className={styles.check} viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="11" fill="currentColor" />
            <path
              d="m7 12.5 3.2 3.2L17 9"
              fill="none"
              stroke="var(--bg)"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <h1 ref={focusTarget} tabIndex={-1}>
            Passkey added
          </h1>
        </div>
        <p>
          Go back to your terminal and type <code>activate</code> to turn it on.
          You have 10 minutes. Then sign in here.
        </p>
        <Link className={buttonClass("secondary", true)} href="/sign-in">
          Go to sign-in
        </Link>
      </div>
    );

  return (
    <>
      <div className={styles.stack}>
        <h1>Add a passkey</h1>
        {state === "missing" && (
          <>
            <p className={styles.lead}>
              To add a passkey, run <code>{command("enroll")}</code> in your
              terminal and open the link it shows. Or paste the link here: then
              your browser&apos;s history does not keep it.
            </p>
            <form
              method="post"
              className={styles.stack}
              onSubmit={(e) => {
                e.preventDefault();
                paste(e.currentTarget);
              }}
            >
              <label className={styles.field}>
                Link or code
                <input
                  name="code"
                  required
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </label>
              <Button block type="submit">
                Add passkey
              </Button>
              <p role="alert" className={`${styles.error} enter`}>
                {error}
              </p>
            </form>
          </>
        )}
        {state === "incomplete" && (
          <p className={styles.lead}>
            This link is incomplete. Copy the whole link from your terminal and
            open it again, or run <code>{command("enroll")}</code> for a new
            one.
          </p>
        )}
        {(state === "ready" || state === "pending" || state === "loading") && (
          <p className={styles.lead}>
            This adds a passkey for signing in to the approvals app. Use a
            browser profile that no AI agent controls.
          </p>
        )}
      </div>
      {state === "loading" && (
        <div className={styles.skeleton} aria-hidden="true" />
      )}
      {(state === "ready" || state === "pending") && (
        <div className={styles.stack}>
          <Button
            block
            pending={state === "pending"}
            pendingLabel="Waiting for your passkey…"
            onClick={() => void add()}
          >
            Add passkey
          </Button>
          <p role="alert" className={`${styles.error} enter`}>
            {error}
          </p>
          {detail && <p className={styles.detail}>{detail}</p>}
          <p className={styles.hint}>
            On Linux, the browser needs a passkey manager, such as Bitwarden, or
            Google Password Manager signed in to Chrome. Without one, Chrome
            asks only for a security key. Or set a password with{" "}
            <code>{command("enroll --password")}</code>.
          </p>
        </div>
      )}
      {(state === "used" || state === "phone") && (
        <p
          ref={focusTarget}
          tabIndex={-1}
          role="alert"
          className={`${styles.error} enter`}
        >
          {state === "used" ? (
            <>
              This link was used or has expired. Run{" "}
              <code>{command("enroll")}</code> for a new one.
            </>
          ) : (
            error
          )}
        </p>
      )}
    </>
  );
}
