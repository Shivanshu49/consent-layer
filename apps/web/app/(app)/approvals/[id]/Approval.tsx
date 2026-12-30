"use client";

import { command } from "../../../../lib/command";
import {
  describeAction,
  describeHeader,
  HOOK_APPROVED,
  PHONE_SHOW_ALL,
  TOO_LARGE,
  describeParams,
  stillNeeded,
  tooLargeToReview,
} from "@consent-layer/core/describe";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../../../components/Button";
import { Countdown } from "../../../../components/Countdown";
import { LiveRegion } from "../../../../components/LiveRegion";
import {
  type Action,
  ActionSchema,
  CAP,
  type Params,
  denyFirst,
  isActionId,
  outcome,
  plain,
} from "../../../../lib/actions";
import { ApiError, api, reasonOf } from "../../../../lib/api";
import { deviceKey } from "../../../../lib/device";
import {
  type Prepared,
  errorDetail,
  passkeyError,
  runPrepared,
} from "../../../../lib/passkey";
import {
  denyWithPhone,
  paramsHash,
  prepareApproval,
  readParams,
} from "../../../../lib/phone-actions";
import { useWhileShown } from "../../../../lib/while-shown";
import styles from "./Approval.module.css";

/** After approving: read the action every 2 s until the gateway reports, at most 10 minutes. */
const POLL_MS = 2_000;
const POLL_FOR_MS = 10 * 60_000;

const keyRefused = (err: unknown) =>
  err instanceof ApiError && err.code === "DEVICE_KEY";

const INCOMPLETE =
  "Couldn't load the full action. Approve stays off until it loads.";
const UNSIGNABLE =
  "The phone cannot sign this text. Deny the action and request a new one.";

type Phase = "idle" | "approving" | "denying" | "approved" | "ended";

/** The phone's trusted display for one action: every param, then Deny or Approve. */
export function Approval({ id }: { id: string }) {
  // Keyed on the id: nothing (a prepared challenge, the params shown) carries over to another.
  return isActionId(id) ? <Review key={id} id={id} /> : <NotAnAction />;
}

function NotAnAction() {
  return (
    <div className={styles.page}>
      <h1>Review action</h1>
      <p>This link isn&apos;t a Consent Layer action.</p>
      <Link href="/">Go to the inbox</Link>
    </div>
  );
}

function Review({ id }: { id: string }) {
  const [action, setAction] = useState<Action | null>(null);
  const [params, setParams] = useState<Params | null>(null);
  // The sha256 of the params shown (paramsHash): Approve exists only once every param is.
  const [shown, setShown] = useState<string | null>(null);
  // Too large to show in full (core REVIEW_LIMITS): it can only be denied.
  const [tooLarge, setTooLarge] = useState(false);
  // Bumped by Retry: read the action and its params again.
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(false);
  // This browser holds a device key the API has not refused: only then can it approve.
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [full, setFull] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [closed, setClosed] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState("");
  const [status, setStatus] = useState("");
  // A kind of call that you always approve: the page offers to stop asking about it.
  const [offer, setOffer] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState({ text: "", id: 0 });
  const statusRef = useRef<HTMLParagraphElement>(null);
  const linesRef = useRef<HTMLPreElement>(null);
  const focusStatus = useRef(false);
  const prepared = useRef<Prepared | null>(null);
  const busy = useRef(false);
  const whileShown = useWhileShown();
  // Off once the API refused this browser's key: a deny then goes without a proof.
  const proof = useRef(true);

  const announce = useCallback(
    (text: string) => setAnnouncement((a) => ({ text, id: a.id + 1 })),
    [],
  );
  const dropKey = () => {
    proof.current = false;
    prepared.current = null;
    setHasKey(false);
    setParams(null);
    setShown(null);
  };
  const settle = (next: Phase, text: string) => {
    setPhase(next);
    setStatus(text);
    announce(text);
    focusStatus.current = true;
  };

  useEffect(() => {
    let gone = false;
    void (async () => {
      let now: Action;
      try {
        now = await api("GET", `/actions/${id}`, ActionSchema);
      } catch (err) {
        if (!gone) setError(reasonOf(err));
        return;
      }
      // Shown once the params are read too: the lines never change under the reader's eyes.
      const key = await deviceKey();
      let read: Params | null = null;
      let hash: string | null = null;
      let large = false;
      let refused = false;
      let failed = "";
      if (now.status === "pending_approval" && key)
        try {
          read = await readParams(id);
          if (read.held && (read.omitted || tooLargeToReview(read.params)))
            large = true;
          else if (read.held) hash = await paramsHash(read.params);
        } catch (err) {
          if (keyRefused(err)) refused = true;
          else failed = err instanceof ApiError ? reasonOf(err) : UNSIGNABLE;
        }
      if (gone) return;
      if (refused) dropKey();
      else setHasKey(key !== null);
      setError(failed);
      setParams(read);
      setShown(hash);
      setTooLarge(large);
      setAction(now);
      setLoading(false);
      // A Retry that loaded every param: say so, and start the reader at the top of the lines.
      if (attempt > 0 && hash) {
        announce("Every parameter loaded.");
        linesRef.current?.focus();
      }
    })();
    return () => {
      gone = true;
    };
  }, [id, attempt, announce]);

  useEffect(() => {
    if (!focusStatus.current || !status) return;
    focusStatus.current = false;
    statusRef.current?.focus();
  }, [status]);

  useEffect(() => {
    if (phase !== "approved") return;
    const until = Date.now() + POLL_FOR_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gone = false;
    const end = (text: string) => {
      setPhase("ended");
      setStatus(text);
      announce(text);
    };
    const check = async () => {
      try {
        const now = await api("GET", `/actions/${id}`, ActionSchema);
        if (gone) return;
        setAction(now);
        if (now.status === "done") return end("Done.");
        if (now.status === "failed")
          return end(
            `It failed: ${plain(now.status_reason ?? "no reason given", CAP.reason)}`,
          );
        if (now.status !== "approved" && now.status !== "executing")
          return end(outcome(now));
      } catch {
        // The next read tries again.
      }
      if (gone) return;
      if (Date.now() < until) timer = setTimeout(() => void check(), POLL_MS);
      else end("No result after 10 minutes. Check the timeline later.");
    };
    timer = setTimeout(() => void check(), POLL_MS);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [phase, id, announce]);

  async function approve() {
    // Two taps in one task both run before React re-renders the button as pending.
    if (busy.current || !shown) return;
    busy.current = true;
    setPhase("approving");
    setError("");
    setDetail("");
    try {
      const more = await runPrepared(prepared, () =>
        whileShown(prepareApproval(id, shown, undefined, setOffer)),
      );
      if (more) {
        // It waits for other people, and you can still deny it.
        if (action) setAction({ ...action, approvals: more });
        return settle("idle", stillNeeded(more));
      }
      // The decision succeeded even if the next status poll cannot reach the API.
      if (action) setAction({ ...action, status: "executing" });
      settle("approved", action?.hook ? HOOK_APPROVED : "Approved. Running…");
    } catch (err) {
      setPhase("idle");
      if (keyRefused(err)) dropKey();
      else {
        setError(passkeyError(err));
        setDetail(errorDetail(err));
      }
    } finally {
      busy.current = false;
    }
  }

  async function deny(name: string) {
    if (busy.current) return;
    busy.current = true;
    setPhase("denying");
    setError("");
    setDetail("");
    try {
      await denyWithPhone(id, { proof: proof.current });
      if (action) setAction({ ...action, status: "denied" });
      settle("ended", `${name} denied. Nothing was sent.`);
    } catch (err) {
      setPhase("idle");
      if (keyRefused(err)) dropKey();
      setError(`Couldn't deny ${name}. ${reasonOf(err)}`);
    } finally {
      busy.current = false;
    }
  }

  const name = action ? plain(action.action, CAP.name) : "";
  const deciding =
    action?.status === "pending_approval" &&
    (phase === "idle" || phase === "approving" || phase === "denying");
  const lines = !action
    ? []
    : params?.held
      ? [
          ...describeHeader(action),
          ...describeParams(
            params.params,
            params.secrets_files ?? [],
            full,
            PHONE_SHOW_ALL,
            params.omitted,
          ),
        ]
      : describeAction(action);
  const first = action ? denyFirst(action) : false;
  // Approve only over every param, read and hashed: never over the preview alone.
  const complete = params?.held === true && shown !== null;
  // Each person approves once. The words that the tap left stay instead of these.
  const voted = action?.approvals?.you ? action.approvals : undefined;

  const alert = (
    <>
      <p role="alert" tabIndex={-1} className={styles.alert}>
        {error}
      </p>
      {detail && <p className={styles.detail}>{detail}</p>}
    </>
  );

  return (
    <div className={styles.page}>
      <h1>Review action</h1>
      {deciding && hasKey === false && <RePair />}
      {!action ? (
        <>
          {alert}
          {!error && (
            <div className={styles.skeleton}>
              <p className="sr-only">Loading the action…</p>
            </div>
          )}
        </>
      ) : (
        <>
          {/* The terminal's lines, each made safe by core, one block per line: a long one wraps
              under its value, not under the labels. */}
          <pre ref={linesRef} tabIndex={-1} className={styles.lines}>
            {lines.map((line, i) => (
              <span key={i} className={styles.line}>
                {line}
              </span>
            ))}
          </pre>
          {params?.held && !full && (
            <Button variant="quiet" onClick={() => setFull(true)}>
              Show everything
            </Button>
          )}
          {/* Where you tapped: what went wrong, what happened, or the choice itself. */}
          <div className={styles.decide}>
            {alert}
            {action.status !== "pending_approval" && phase === "idle" && (
              <div>
                <p className={styles.status}>No longer waiting.</p>
                <p>{outcome(action)}</p>
              </div>
            )}
            {status && (
              <p ref={statusRef} tabIndex={-1} className={styles.status}>
                {status}
              </p>
            )}
            {offer && (
              <p>
                You always approve such calls.{" "}
                <Link href={`/rules?trust=${offer}`}>
                  Read what happens if you stop being asked
                </Link>
              </p>
            )}
            {deciding && hasKey && tooLarge && (
              <p className={styles.status}>{TOO_LARGE}</p>
            )}
            {deciding && voted && !status && (
              <p className={styles.status}>{stillNeeded(voted)}</p>
            )}
            {deciding && hasKey && !complete && !tooLarge && !voted && (
              <div className={styles.incomplete}>
                <p className={styles.status}>{INCOMPLETE}</p>
                <Button
                  variant="secondary"
                  pending={loading}
                  pendingLabel="Loading…"
                  onClick={() => {
                    prepared.current = null;
                    setLoading(true);
                    setAttempt((n) => n + 1);
                  }}
                >
                  Retry
                </Button>
              </div>
            )}
            {deciding &&
              (closed ? (
                <p className={styles.status}>Approval window closed.</p>
              ) : (
                <>
                  {action.expires_at && (
                    <p>
                      <Countdown
                        to={action.expires_at}
                        running="Expires in"
                        ended="Window closed"
                        spokenEnd={`The approval window for ${name} closed.`}
                        label={name}
                        announce={announce}
                        onEnd={() => setClosed(true)}
                      />
                    </p>
                  )}
                  {/* Deny always left, Approve always right, the same size. The filled one is
                      Deny when content the agent read asked or a value needs review. */}
                  <div className={styles.buttons}>
                    <Button
                      variant={first ? "primary" : "secondary"}
                      block
                      pending={phase === "denying"}
                      pendingLabel="Denying…"
                      blocked={phase === "approving"}
                      onClick={() => void deny(name)}
                    >
                      Deny
                    </Button>
                    {hasKey && complete && !voted && (
                      <Button
                        variant={first ? "secondary" : "primary"}
                        block
                        pending={phase === "approving"}
                        pendingLabel="Waiting for your passkey…"
                        blocked={phase === "denying"}
                        onClick={() => void approve()}
                      >
                        Approve
                      </Button>
                    )}
                  </div>
                </>
              ))}
          </div>
        </>
      )}
      <Link href="/">Go to the inbox</Link>
      <LiveRegion message={announcement.text} id={announcement.id} />
    </div>
  );
}

function RePair() {
  return (
    <section className={styles.repair} aria-labelledby="repair-heading">
      <h2 id="repair-heading">Re-pair this phone</h2>
      <p>
        Open the action on your paired phone. To pair this phone again, run{" "}
        <code>{command("enroll --phone")}</code> in your terminal and scan the
        code.
      </p>
    </section>
  );
}
