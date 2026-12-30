"use client";

import { useState } from "react";
import { CAP, plain } from "../../../lib/actions";
import { api, reasonOf } from "../../../lib/api";
import {
  type Overview,
  OverviewSchema,
  type Team,
  TeamSchema,
  axisTop,
} from "../../../lib/team";
import { usePolling } from "../../../lib/use-polling";
import styles from "./Team.module.css";

const POLL_MS = 30_000;
const number = (n: number) => n.toLocaleString();
/** A day of the API is a day in UTC, wherever you are. */
const dayName = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
  });
const questions = (n: number) => `${number(n)} question${n === 1 ? "" : "s"}`;

/** How often a person was asked: one column for each day, and the same as a table. */
function Questions({ days }: { days: Overview["asked"] }) {
  const top = axisTop(Math.max(...days.map((d) => d.count)));
  const all = days.reduce((sum, d) => sum + d.count, 0);
  return (
    <section>
      <h2>Questions each day</h2>
      <p className={styles.note}>
        How often your agents had to wait for a person. Days are in UTC.
      </p>
      <div
        className={styles.chart}
        role="img"
        aria-label={`Questions each day: ${number(all)} in the last ${days.length} days. The table below has each day.`}
      >
        <div className={styles.axis}>
          <span>{number(top)}</span>
          <span>{number(top / 2)}</span>
          <span>0</span>
        </div>
        <div className={styles.plot}>
          {days.map((d) => (
            <div
              key={d.day}
              className={styles.slot}
              data-says={`${questions(d.count)}, ${dayName(d.day)}`}
            >
              <div
                className={styles.bar}
                style={{ height: `${(100 * d.count) / top}%` }}
              />
            </div>
          ))}
        </div>
        <div className={styles.ends}>
          <span>{days[0] && dayName(days[0].day)}</span>
          <span>Today</span>
        </div>
      </div>
      <details>
        <summary>Show as a table</summary>
        <table className={styles.table}>
          <caption className="sr-only">Questions each day</caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col" className={styles.count}>
                Questions
              </th>
            </tr>
          </thead>
          <tbody>
            {days.map((d) => (
              <tr key={d.day}>
                <th scope="row">{dayName(d.day)}</th>
                <td className={styles.count}>{number(d.count)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </section>
  );
}

/** The team's page. It only shows: the terminal changes the team, the inbox has the decisions. */
export function TeamPage() {
  const [data, setData] = useState<{ team: Team; view: Overview } | null>(null);
  const [error, setError] = useState("");
  usePolling(async () => {
    try {
      const [team, view] = await Promise.all([
        api("GET", "/team", TeamSchema),
        api("GET", "/team/overview", OverviewSchema),
      ]);
      setData({ team, view });
      setError("");
    } catch (err) {
      setError(`Couldn't load the team. ${reasonOf(err)}`);
    }
  }, POLL_MS);

  const problem = (
    <p role="alert" className={styles.alert}>
      {error}
    </p>
  );
  if (!data)
    return (
      <div className={styles.page}>
        <h1>Team</h1>
        {problem}
        {!error && <p className={styles.note}>Loading…</p>}
      </div>
    );
  const { team, view } = data;
  if (team.name === null)
    return (
      <div className={styles.page}>
        <h1>Team</h1>
        <p>
          There is no team. The person who runs Consent Layer can start one.
        </p>
      </div>
    );
  const of = (id: string) =>
    view.people.find((p) => p.id === id) ?? { approved: 0, denied: 0 };
  const sum = (key: "approved" | "denied") =>
    view.people.reduce((all, p) => all + p[key], 0);
  // Who left stays for as long as the numbers have something of them.
  const people = team.people.filter(
    (p) => p.removed_at === null || of(p.id).approved + of(p.id).denied > 0,
  );
  return (
    <div className={`${styles.page} enter`}>
      <h1>{plain(team.name, CAP.name)}</h1>
      {problem}
      <h2>The last 30 days</h2>
      <dl className={styles.tiles}>
        {(
          [
            ["Waiting now", view.waiting],
            ["Approvals", sum("approved")],
            ["Denials", sum("denied")],
            ["Blocked by your rules", view.blocked],
            ["From untrusted content", view.untrusted],
            ["Failed", view.failed],
          ] as const
        ).map(([name, n]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{number(n)}</dd>
          </div>
        ))}
      </dl>
      <Questions days={view.asked} />
      <section>
        <h2>People</h2>
        <div
          className={styles.scroll}
          role="region"
          aria-label="People"
          tabIndex={0}
        >
          <table className={styles.table}>
            <caption className="sr-only">People</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Role</th>
                <th scope="col">Phone</th>
                <th scope="col" className={styles.count}>
                  Approvals
                </th>
                <th scope="col" className={styles.count}>
                  Denials
                </th>
              </tr>
            </thead>
            <tbody>
              {people.map((p) => (
                <tr key={p.id}>
                  <th scope="row">{plain(p.name, CAP.name)}</th>
                  <td>
                    {p.removed_at === null ? plain(p.role, CAP.name) : "left"}
                  </td>
                  <td>{p.phone ? "paired" : "none"}</td>
                  <td className={styles.count}>{number(of(p.id).approved)}</td>
                  <td className={styles.count}>{number(of(p.id).denied)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {view.top.length > 0 && (
        <section>
          <h2>Most frequent actions</h2>
          <table className={styles.table}>
            <caption className="sr-only">Most frequent actions</caption>
            <thead>
              <tr>
                <th scope="col">Action</th>
                <th scope="col" className={styles.count}>
                  Calls
                </th>
              </tr>
            </thead>
            <tbody>
              {view.top.map((it) => (
                <tr key={it.action}>
                  <th scope="row">{plain(it.action, CAP.name)}</th>
                  <td className={styles.count}>{number(it.count)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
