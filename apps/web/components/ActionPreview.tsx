import { ASKED_BY_WORDS, RISK_WORDS } from "@consent-layer/core/action-words";
import { type Action, CAP, plain, previewRows } from "../lib/actions";
import styles from "./ActionPreview.module.css";

const TERMINAL = "Your terminal shows every param.";
const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

/** A warning triangle: icon plus words, never colour alone. */
export const WarnIcon = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 20 20" aria-hidden="true">
    <path
      d="M10 2.5 18 17H2z"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinejoin="round"
    />
    <path
      d="M10 8v4M10 14.2v.3"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
    />
  </svg>
);

/** Risk in words, and who asked: content the agent read stands out. */
export function RiskAndSource({ action }: { action: Action }) {
  const untrusted = action.provenance === "untrusted_content";
  return (
    <dl className={styles.facts}>
      {action.reverts && (
        <div>
          <dt>Revert</dt>
          <dd>
            {action.provenance === "user" && "You asked for this. "}
            It reverses action <code>{action.reverts}</code>.{" "}
            {action.provenance_detail &&
              plain(action.provenance_detail, CAP.reason)}
          </dd>
        </div>
      )}
      {action.summary && (
        <div>
          <dt>Summary</dt>
          <dd className={styles.summary}>
            {plain(action.summary, CAP.message)}
          </dd>
        </div>
      )}
      <div>
        <dt>Risk</dt>
        <dd>
          {RISK_WORDS.get(action.risk)} (level {action.risk} of 3)
        </dd>
      </div>
      <div>
        <dt>Asked by</dt>
        <dd className={untrusted ? styles.untrusted : undefined}>
          {untrusted ? (
            <>
              <WarnIcon className={styles.icon} />
              Content the agent read asked for this, not you.
            </>
          ) : (
            (ASKED_BY_WORDS.get(action.provenance) ??
            plain(action.provenance, CAP.name))
          )}
        </dd>
      </div>
    </dl>
  );
}

/** The manifest's preview of the params, and what it could not show. */
export function PreviewTable({ action }: { action: Action }) {
  const preview = previewRows(action.params_preview);
  if (preview.noManifest)
    return (
      <p className={styles.note}>
        Consent Layer can&apos;t show this action&apos;s details: the tool has
        no manifest. {TERMINAL}
      </p>
    );
  const notes = [
    preview.hidden && `${plural(preview.hidden, "field", "fields")} hidden.`,
    preview.cut && `${plural(preview.cut, "value", "values")} cut short (…).`,
    preview.more &&
      `${plural(preview.more, "more field", "more fields")} not listed.`,
  ].filter(Boolean);
  return (
    <>
      {preview.rows.length > 0 && (
        <table className={styles.table}>
          <caption>What it would do</caption>
          <tbody>
            {preview.rows.map((row, i) => (
              <tr key={i}>
                <th scope="row">{row.label}</th>
                <td>
                  <span className={styles.value}>{row.value}</span>
                  {row.unusual && (
                    <span className={styles.marker}>
                      <WarnIcon className={styles.icon} />
                      Contains characters this page can&apos;t show. Check it in
                      the terminal.
                    </span>
                  )}
                  {row.note && (
                    <span className={`${styles.note} ${styles.rowNote}`}>
                      {row.note}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {notes.length > 0 && (
        <p className={styles.note}>
          {notes.join(" ")} {TERMINAL}
        </p>
      )}
    </>
  );
}

/** Why Consent Layer asks: its reason, the provenance detail, the rule and the decision. */
/** Why the action was held; with `record`, also where it stands now and its id (timeline). */
export function WhyAsked({
  action,
  record = false,
}: {
  action: Action;
  record?: boolean;
}) {
  return (
    <dl className={styles.why}>
      <div>
        <dt>Reason</dt>
        <dd>{plain(action.reason, CAP.reason)}</dd>
      </div>
      {action.provenance_detail && (
        <div>
          <dt>Where it came from</dt>
          <dd>{plain(action.provenance_detail, CAP.reason)}</dd>
        </div>
      )}
      <div>
        <dt>Rule</dt>
        <dd>
          <code>{plain(action.rule_id, CAP.name)}</code>
        </dd>
      </div>
      <div>
        <dt>Decision</dt>
        <dd>{plain(action.decision, CAP.name)}</dd>
      </div>
      {record && action.status_reason && (
        <div>
          <dt>Status note</dt>
          <dd>{plain(action.status_reason, CAP.reason)}</dd>
        </div>
      )}
      {action.reverts && (
        <div>
          <dt>Reverts action</dt>
          <dd>
            <code>{action.reverts}</code>
          </dd>
        </div>
      )}
      {record && (
        <div>
          <dt>Action id</dt>
          <dd>
            <code>{action.id}</code>
          </dd>
        </div>
      )}
    </dl>
  );
}
