"use client";

import { stillNeeded } from "@consent-layer/core/describe";
import { TRUST_APPROVALS } from "@consent-layer/core/trust-review";
import { use, useEffect, useRef, useState } from "react";
import { type Display, DisplayContext } from "../../../components/AppShell";
import { Button } from "../../../components/Button";
import { ApiError, plain, reasonOf } from "../../../lib/api";
import { command } from "../../../lib/command";
import { type Prepared, passkeyError, runPrepared } from "../../../lib/passkey";
import { type PhoneChange, prepareChange } from "../../../lib/phone-actions";
import {
  type Gateway,
  type Pending,
  type Section,
  type ToolReview,
  type Trust,
  PAGE_SIZE,
  readPage,
  readRevision,
  readTools,
  readTrust,
  resetTrust,
  reviewGateway,
} from "../../../lib/rules";
import { useWhileShown } from "../../../lib/while-shown";
import styles from "./Rules.module.css";

type Row = Gateway | Pending | ToolReview | Trust;
/** A kind of call opened by a link has no targets yet: Details reads it by its id. */
type Item = Row | Pick<Trust, "id" | "targets">;
type Review =
  | { hash: string }
  | Awaited<ReturnType<typeof readRevision>>
  | Awaited<ReturnType<typeof readTools>>
  | Awaited<ReturnType<typeof readTrust>>;
const titles = ["Revisions", "Gateways", "Tools", "Trust"] as const;
const idText = (id: string) => plain(id, 26);

export function Rules({ trust }: { trust?: string | undefined }) {
  const display = use(DisplayContext);
  const [section, setSection] = useState<Section>(
    trust ? "Trust" : "Revisions",
  );
  const [item, setItem] = useState<Item | null>(
    trust ? { id: trust, targets: [] } : null,
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const result = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (notice) result.current?.focus();
    else if (item) heading.current?.focus();
  }, [item, notice]);

  function close(message = "") {
    setItem(null);
    setNotice(message);
    if (!message) heading.current?.focus();
  }

  if (display === "checking")
    return (
      <>
        <h1>Rules</h1>
        <p>Checking this device…</p>
      </>
    );

  return (
    <div className={styles.page}>
      <h1 ref={heading} tabIndex={-1}>
        {!item
          ? "Rules"
          : "targets" in item
            ? "Review trust"
            : "confirmed" in item
              ? "Review gateway"
              : "server" in item
                ? "Review tools"
                : "Review revision"}
      </h1>
      <div className={styles.tabs} role="group" aria-label="Rules">
        {titles.map((title) => (
          <Button
            key={title}
            variant="quiet"
            aria-pressed={section === title}
            blocked={busy}
            onClick={() => {
              setSection(title);
              close();
            }}
          >
            {title}
          </Button>
        ))}
      </div>
      {notice && (
        <p className={styles.notice} ref={result} role="status" tabIndex={-1}>
          {notice}
        </p>
      )}
      {item ? (
        <Details
          key={item.id}
          item={item}
          display={display}
          onBusy={setBusy}
          close={close}
        />
      ) : (
        <List
          key={section}
          section={section}
          open={(row) => {
            setNotice("");
            setItem(row);
          }}
        />
      )}
    </div>
  );
}

function List({
  section,
  open,
}: {
  section: Section;
  open: (item: Item) => void;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [after, setAfter] = useState<string>();
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let gone = false;
    void readPage(section, after).then(
      (page) => {
        if (gone) return;
        setRows((previous) => (after ? [...previous, ...page] : page));
        setMore(page.length === PAGE_SIZE);
        setLoading(false);
      },
      (err) => {
        if (gone) return;
        setError(reasonOf(err));
        setLoading(false);
      },
    );
    return () => {
      gone = true;
    };
  }, [section, after, attempt]);

  return (
    <>
      <h2>
        {
          {
            Revisions: "Pending revisions",
            Gateways: "Gateways",
            Tools: "New and changed tools",
            Trust: "Calls that you always approve",
          }[section]
        }
      </h2>
      {rows.length > 0 && (
        <ul className={styles.list}>
          {rows.map((row) => (
            <li key={row.id} className="enter">
              <button
                type="button"
                className={styles.row}
                onClick={() => open(row)}
              >
                <span className={styles.id}>{idText(row.id)}</span>
                {"targets" in row ? (
                  <>
                    <span>
                      {plain(row.tool, 200)} of the server{" "}
                      {plain(row.server, 200)}, to{" "}
                      {plain(row.targets.join(", "), 300)}
                    </span>
                    <span>
                      {row.confirmed_at ? "Does not ask you" : "Asks you"}
                    </span>
                  </>
                ) : "confirmed" in row ? (
                  <span>
                    {row.confirmed ? "Shares limits" : "Separate limits"}
                  </span>
                ) : "server" in row ? (
                  <span>From server {plain(row.server, 200)}</span>
                ) : (
                  <span>From gateway {idText(row.proposed_by)}</span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
      {loading && (
        <p role="status" className={styles.loading}>
          Loading…
        </p>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {!loading && !error && rows.length === 0 && (
        <p>
          {
            {
              Revisions: "No revisions need your review.",
              Gateways: "No gateway has connected yet.",
              Tools: "No tools need your review.",
              Trust: `Nothing yet. After you approve the same kind of call ${TRUST_APPROVALS} times, it is here.`,
            }[section]
          }
        </p>
      )}
      {!loading && (
        <Button
          variant="secondary"
          onClick={() => {
            setLoading(true);
            setError("");
            if (more && !error) setAfter(rows.at(-1)?.id);
            else {
              if (!error) setAfter(undefined);
              setAttempt((n) => n + 1);
            }
          }}
        >
          {error ? "Retry" : more ? "Show more" : "Reload list"}
        </Button>
      )}
    </>
  );
}

const success = {
  confirm_revision: "Revision confirmed.",
  reject_revision: "Revision rejected.",
  confirm_gateway: "Gateway confirmed.",
  revoke_gateway: "Gateway revoked.",
  confirm_tools: "Tools confirmed.",
  confirm_trust: "Confirmed. These calls do not ask you any more.",
};
type Op = keyof typeof success;

function Details({
  item,
  display,
  close,
  onBusy,
}: {
  item: Item;
  display: Display;
  close: (message?: string) => void;
  onBusy: (busy: boolean) => void;
}) {
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState<Op | "reset_trust">();
  const busy = useRef(false);
  const alert = useRef<HTMLParagraphElement>(null);
  const prepared = useRef<Prepared | null>(null);
  const operation = useRef<Op | null>(null);
  const whileShown = useWhileShown();
  useEffect(() => {
    let gone = false;
    const read =
      "targets" in item
        ? readTrust(item.id)
        : "confirmed" in item
          ? reviewGateway(item).then((hash) => ({ hash }))
          : "server" in item
            ? readTools(item)
            : readRevision(item);
    void read.then(
      (data) => {
        if (!gone) setReview(data);
      },
      (err) => {
        if (!gone) setError(reasonOf(err));
      },
    );
    return () => {
      gone = true;
    };
  }, [item]);
  useEffect(() => {
    if (error) alert.current?.focus();
  }, [error]);

  async function decide(op: Op) {
    if (busy.current || !review) return;
    busy.current = true;
    onBusy(true);
    setPending(op);
    setError("");
    // A second tap can retry the same passkey challenge, never the opposite decision.
    if (operation.current !== op) prepared.current = null;
    operation.current = op;
    const change: PhoneChange = {
      op,
      target: item.id,
      content_hash: review.hash,
      ...("against" in review ? { against: review.against } : {}),
    };
    try {
      const more = await runPrepared(prepared, () =>
        whileShown(prepareChange(change)),
      );
      close(more ? stillNeeded(more, "rules") : success[op]);
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.status === 409 || err.code === "DEVICE_KEY")
      )
        setReview(undefined);
      setError(passkeyError(err));
    } finally {
      busy.current = false;
      onBusy(false);
      setPending(undefined);
    }
  }
  /** Asks again: every browser that you signed in may do that. */
  async function reset() {
    if (busy.current) return;
    busy.current = true;
    onBusy(true);
    setPending("reset_trust");
    setError("");
    try {
      const stopped = await resetTrust(item.id);
      close(
        `You are asked about these calls again. ${stopped} waiting ${stopped === 1 ? "call" : "calls"} stopped.`,
      );
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      busy.current = false;
      onBusy(false);
      setPending(undefined);
    }
  }
  const choice = (op: Op, label: string) => (
    <Button
      variant={op === "reject_revision" ? "secondary" : "primary"}
      block
      blocked={Boolean(pending)}
      pending={pending === op}
      pendingLabel="Waiting for your passkey…"
      onClick={() => void decide(op)}
    >
      {label}
    </Button>
  );

  const trusted = review && "trust" in review && review.confirmed;

  return (
    <>
      <div className={styles.facts}>
        <p className={styles.id}>{idText(item.id)}</p>
        {"confirmed" in item ? (
          <>
            <p>First seen {plain(item.first_seen_at, 40)}</p>
            <p>Last seen {plain(item.last_seen_at, 40)}</p>
          </>
        ) : "targets" in item ? null : (
          <>
            {"server" in item && <p>From server {plain(item.server, 200)}</p>}
            <p>From gateway {idText(item.proposed_by)}</p>
            <p>Created {plain(item.created_at, 40)}</p>
          </>
        )}
      </div>
      {review && "changes" in review && (
        <>
          <h2>Changes</h2>
          <p className={styles.note}>
            {review.against
              ? `Compared with confirmed revision ${idText(review.against)}.`
              : "No rules are confirmed yet."}{" "}
            Other pending revisions can still restrict actions.
          </p>
          <pre>{review.changes.join("\n") || "No changes."}</pre>
          <h2>Proposed rules</h2>
          <pre>{review.rules.join("\n") || "No rules."}</pre>
          <p className={styles.note}>
            Verified SHA-256{" "}
            <span className={styles.id}>{plain(review.hash, 64)}</span>
          </p>
          <p>
            Confirmation also lets this gateway share your limits. Rejection
            removes the restrictions that this revision added.
          </p>
        </>
      )}
      {review && "tools" in review && (
        <>
          <h2>What the server tells your agent</h2>
          <p className={styles.note}>
            An agent reads these texts as instructions. A line with + is new, a
            line with - is gone, and ! is a warning.
          </p>
          <pre>{review.tools.join("\n")}</pre>
          <p>
            Until you confirm, agents do not see these texts, and each call of
            these tools waits for you. If something looks wrong, do not confirm:
            remove the server from your MCP client.
          </p>
        </>
      )}
      {review && "trust" in review && <pre>{review.trust.join("\n")}</pre>}
      {review && "confirmed" in item && (
        <p>
          {item.confirmed
            ? "This gateway shares your limits. Revocation separates its limits and cancels its held actions."
            : "This gateway has separate limits. Confirmation lets it share limits with your other confirmed gateways."}
        </p>
      )}
      {!review && !error && (
        <p role="status" className={styles.loading}>
          Checking the details…
        </p>
      )}
      {error && (
        <p role="alert" tabIndex={-1} ref={alert} className={styles.error}>
          {error}
        </p>
      )}
      {trusted && (
        <Button
          variant="secondary"
          block
          pending={pending === "reset_trust"}
          pendingLabel="Resetting…"
          onClick={() => void reset()}
        >
          Ask me again
        </Button>
      )}
      {review && !trusted && display !== "phone" && (
        <p className={styles.note}>
          {display === "terminal" ? (
            <>
              This browser only shows it. Decide in your terminal:{" "}
              <code>
                {command(
                  "targets" in item
                    ? "trust"
                    : "confirmed" in item
                      ? "gateways"
                      : "server" in item
                        ? "tools"
                        : "revisions",
                )}
              </code>
            </>
          ) : (
            "This browser only shows it. Decide on your paired phone, in Rules."
          )}
        </p>
      )}
      {review &&
        !trusted &&
        display === "phone" &&
        ("targets" in item ? (
          choice("confirm_trust", "Do not ask me about these calls")
        ) : "confirmed" in item ? (
          item.confirmed ? (
            choice("revoke_gateway", "Revoke gateway")
          ) : (
            choice("confirm_gateway", "Confirm gateway")
          )
        ) : "server" in item ? (
          choice("confirm_tools", "Confirm tools")
        ) : (
          <div className={styles.choices}>
            {choice("reject_revision", "Reject revision")}
            {choice("confirm_revision", "Confirm revision")}
          </div>
        ))}
      <Button
        variant="quiet"
        blocked={Boolean(pending)}
        onClick={() => close()}
      >
        Back to list
      </Button>
    </>
  );
}
