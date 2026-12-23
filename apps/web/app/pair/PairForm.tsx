"use client";

import { command } from "../../lib/command";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import * as z from "zod/mini";
import { Button } from "../../components/Button";
import { ApiError, api } from "../../lib/api";
import {
  NoKeyStore,
  createDeviceKey,
  iosOutsideHomeScreen,
  phoneCode,
} from "../../lib/device";
import {
  type Prepared,
  errorDetail,
  passkeyError,
  prepareRegistration,
  runPrepared,
  signInWithPasskey,
} from "../../lib/passkey";
import { confirmPendingKey } from "../../lib/phone-actions";
import auth from "../auth.module.css";
import styles from "./pair.module.css";

type State =
  | "loading"
  | "missing"
  | "incomplete"
  | "ios"
  | "ready"
  | "pending"
  | "used"
  | "wrong"
  | "done";

const CODE = /^[A-Za-z0-9_-]{43}$/;
const Redeemed = z.object({
  handle: z.string(),
  expires_at: z.string(),
  pairing_token: z.string(),
});

const NOT_A_LINK =
  "This isn't a pairing link. Copy the whole link again, then paste it here.";

/** The code of a pairing link for this app, or null. */
function codeOf(link: string): string | null {
  try {
    const url = new URL(link.trim());
    const code = url.hash.slice(1);
    return url.origin === window.location.origin &&
      url.pathname === "/pair" &&
      CODE.test(code)
      ? code
      : null;
  } catch {
    return null;
  }
}

// As on /enroll: the code is kept in memory only, the address bar shows just /pair, and a link
// pasted into an open tab (a hash change) is read again.
let link: { code: string | null; present: boolean } | undefined;
function takeCode() {
  const hash = window.location.hash.slice(1);
  if (hash || !link) {
    link = { code: CODE.test(hash) ? hash : null, present: hash !== "" };
    if (window.location.hash || window.location.search)
      window.history.replaceState(null, "", "/pair");
  }
  return link;
}

/** A Home Screen app: on iOS it has storage of its own, and no address bar to open a link in. */
const standalone = () =>
  (navigator as { standalone?: unknown }).standalone === true ||
  matchMedia("(display-mode: standalone)").matches;

/** The code in groups of 4, "7K3M 9QPD": the terminal reads it with or without the spaces. */
const grouped = (code: string) =>
  code.replace(/-/g, "").replace(/(.{4})(?=.)/g, "$1 ");

/** "7K3M 9QPD" read out one character at a time. */
const spelled = (code: string) =>
  code
    .split(" ")
    .map((group) => group.split("").join(" "))
    .join(", ");

function Steps({ children }: { children: ReactNode }) {
  return <ol className={styles.steps}>{children}</ol>;
}

export function PairForm() {
  const router = useRouter();
  const [state, setState] = useState<State>("loading");
  const [error, setError] = useState("");
  const [detail, setDetail] = useState("");
  const [pairing, setPairing] = useState("");
  const [copied, setCopied] = useState<"" | "yes" | "no">("");
  const [signingIn, setSigningIn] = useState(false);
  // The Home Screen app opened without a link: the link copied in Safari is pasted here.
  const [pasting, setPasting] = useState(false);
  const code = useRef<string | null>(null);
  const pasted = useRef<HTMLInputElement>(null);
  const focusTarget = useRef<HTMLHeadingElement & HTMLParagraphElement>(null);
  // Kept for a retry: the key made for this link, the handle and token the press got for it,
  // and whether the passkey was added. The code is spent once.
  const made = useRef<Awaited<ReturnType<typeof createDeviceKey>> | null>(null);
  const opened = useRef<z.infer<typeof Redeemed> | null>(null);
  const added = useRef(false);
  // Kept after a cancelled passkey, at most PREPARED_FOR_MS: the retry asks for the passkey
  // straight from the tap (see Prepared).
  const prepared = useRef<Prepared | null>(null);

  useEffect(() => {
    const read = () => {
      const taken = takeCode();
      code.current = taken.code;
      made.current = opened.current = null;
      added.current = false;
      setError("");
      setDetail("");
      setCopied("");
      setPasting(false);
      if (iosOutsideHomeScreen())
        setState(taken.code ? "ios" : taken.present ? "incomplete" : "missing");
      else if (taken.code) setState("ready");
      else if (taken.present) setState("incomplete");
      else if (standalone()) {
        setPasting(true);
        setState("ready");
      } else setState("missing");
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);

  // The button is gone in these states: move focus to what replaced it, so it is read out.
  useEffect(() => {
    if (state === "done" || state === "used" || state === "wrong")
      focusTarget.current?.focus();
  }, [state]);

  async function pair() {
    if (pasting) {
      const next = codeOf(pasted.current?.value ?? "");
      if (!next) {
        setError(NOT_A_LINK);
        setDetail("");
        return;
      }
      // Another link: nothing from the last one carries over.
      if (next !== code.current) {
        code.current = next;
        made.current = opened.current = prepared.current = null;
        added.current = false;
      }
    }
    if (!code.current) return;
    setState("pending");
    setError("");
    setDetail("");
    try {
      // Made just before the press spends the code, and kept in this browser only once the
      // passkey exists, as pending: it replaces the key of an earlier pairing only once the API
      // takes it, after sign-in (confirmPendingKey), so a pairing that fails changes nothing.
      made.current ??= await createDeviceKey();
      opened.current ??= await api("POST", "/enrollments/redeem", Redeemed, {
        code: code.current,
        device_key: made.current.publicKey,
      });
      if (!added.current) {
        const { handle } = opened.current;
        await runPrepared(prepared, () => prepareRegistration(handle));
        added.current = true;
      }
      await made.current.keep();
      setPairing(
        grouped(
          await phoneCode(
            opened.current.pairing_token,
            made.current.fingerprint,
          ),
        ),
      );
      setState("done");
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 401 &&
        err.code !== "FORWARDER_MISMATCH"
      )
        setState("used");
      else if (err instanceof ApiError && err.code === "DESKTOP_LINK") {
        setError(err.reason);
        setState("wrong");
      } else if (err instanceof NoKeyStore) {
        setError(err.message);
        setState("ready");
      } else {
        setError(passkeyError(err));
        setDetail(errorDetail(err));
        setState("ready");
      }
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(
        `${window.location.origin}/pair#${code.current ?? ""}`,
      );
      setCopied("yes");
    } catch {
      setCopied("no");
    }
  }

  async function signIn() {
    setSigningIn(true);
    setError("");
    setDetail("");
    try {
      await signInWithPasskey();
      // Signed in with the new passkey: its key is in use from now on, if the API takes it.
      await confirmPendingKey().catch(() => false);
      // Stays pending until the app opens: success is the next page.
      router.replace("/");
    } catch (err) {
      setError(passkeyError(err));
      setDetail(errorDetail(err));
      setSigningIn(false);
    }
  }

  const alert = (
    <>
      <p role="alert" className={`${auth.error} enter`}>
        {error}
      </p>
      {detail && <p className={auth.detail}>{detail}</p>}
    </>
  );

  if (state === "done")
    return (
      <>
        <section
          className={`${styles.pairing} enter`}
          aria-labelledby="pairing-heading"
        >
          <h1 id="pairing-heading" ref={focusTarget} tabIndex={-1}>
            Type this code in your terminal
          </h1>
          <p className={styles.code}>
            <span aria-hidden="true">{pairing}</span>
            <span className="sr-only">{spelled(pairing)}</span>
          </p>
          <p>
            You have 5 minutes. Then sign in here with the passkey you just
            made.
          </p>
        </section>
        <div className={styles.actions}>
          {alert}
          <Button
            block
            pending={signingIn}
            pendingLabel="Waiting for your passkey…"
            onClick={() => void signIn()}
          >
            Sign in
          </Button>
        </div>
      </>
    );

  if (state === "ios")
    return (
      <>
        <div className={auth.stack}>
          <h1>Add Consent Layer to your Home Screen first</h1>
          <p className={auth.lead}>
            On an iPhone, only the Home Screen app can get approval
            notifications, so the phone is paired there.
          </p>
        </div>
        <Steps>
          <li>Tap Copy link.</li>
          <li>Tap Share, then Add to Home Screen.</li>
          <li>
            Open Consent Layer from your Home Screen, tap Pair this phone, and
            paste the link.
          </li>
        </Steps>
        <div className={styles.actions}>
          {copied === "no" && (
            <div className={auth.stack}>
              <p role="alert" className={auth.error}>
                Couldn&apos;t copy the link. Select it below and copy it.
              </p>
              <label className={styles.label}>
                <span>Pairing link</span>
                <input
                  className={styles.field}
                  readOnly
                  value={`${window.location.origin}/pair#${code.current ?? ""}`}
                  onFocus={(e) => e.currentTarget.select()}
                />
              </label>
            </div>
          )}
          <Button block onClick={() => void copy()}>
            {copied === "yes" ? "Link copied" : "Copy link"}
          </Button>
        </div>
      </>
    );

  return (
    <>
      <div className={auth.stack}>
        <h1>Pair this phone</h1>
        {state === "missing" && (
          <p className={auth.lead}>
            To pair this phone, run <code>{command("enroll --phone")}</code> in
            your terminal and scan the QR code with this phone&apos;s camera.
          </p>
        )}
        {state === "incomplete" && (
          <p className={auth.lead}>
            This link is incomplete. Scan the QR code in your terminal again, or
            run <code>{command("enroll --phone")}</code> for a new one.
          </p>
        )}
        {(state === "ready" || state === "pending" || state === "loading") && (
          <p className={auth.lead}>
            Use the phone you&apos;ll approve with. Don&apos;t pair a computer.
          </p>
        )}
      </div>
      {/* Where the button will be: nothing moves when the script has loaded. */}
      {state === "loading" && (
        <div className={styles.actions}>
          <div className={auth.skeleton} aria-hidden="true" />
        </div>
      )}
      {(state === "ready" || state === "pending") && (
        <>
          <Steps>
            {pasting && <li>Paste the link you copied in Safari.</li>}
            <li>
              Tap Pair this phone, then make a passkey when your phone asks.
            </li>
            <li>Type the code this page shows into your terminal.</li>
            <li>Sign in here with that passkey.</li>
          </Steps>
          <div className={styles.actions}>
            {pasting && (
              <label className={styles.label}>
                <span>Pairing link</span>
                <input
                  ref={pasted}
                  className={styles.field}
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                />
              </label>
            )}
            {alert}
            <Button
              block
              pending={state === "pending"}
              pendingLabel="Waiting for your passkey…"
              onClick={() => void pair()}
            >
              Pair this phone
            </Button>
          </div>
        </>
      )}
      {(state === "used" || state === "wrong") && (
        <p
          ref={focusTarget}
          tabIndex={-1}
          role="alert"
          className={`${auth.error} enter`}
        >
          {state === "used" ? (
            <>
              This link was used or has expired. Don&apos;t type any code in
              your terminal. Press Ctrl-C there, then run{" "}
              <code>{command("enroll --phone")}</code> for a new one.
            </>
          ) : (
            error
          )}
        </p>
      )}
    </>
  );
}
