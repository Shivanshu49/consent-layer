import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { safe } from "@consent-layer/core";
import { z } from "zod";
import type { Io } from "./approve.js";
import { GENESIS_HASH, eventHash } from "./audit-hash.js";
import { COMPLIANCE } from "./compliance.js";

/** Changes that report.md lists. All of them are in events.jsonl. */
const MAX_LISTED = 500;

const Event = z.object({
  seq: z.int(),
  id: z.string(),
  action_id: z.string().nullable(),
  event_type: z.string(),
  actor: z.string(),
  agent: z.string().nullable(),
  source: z.string(),
  payload: z.record(z.string(), z.unknown()),
  occurred_at: z.string(),
  recorded_at: z.string(),
  prev_hash: z.string(),
  hash: z.string(),
});
type Event = z.infer<typeof Event>;
const Page = z.object({
  events: z.array(Event),
  next_after: z.int().nullable(),
});
const TeamView = z.object({
  name: z.string().nullable(),
  people: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      role: z.string(),
      added_at: z.string().nullable(),
      removed_at: z.string().nullable(),
    }),
  ),
});
const Check = z.object({
  valid: z.boolean(),
  head: z.object({ seq: z.int(), hash: z.string() }).nullable(),
  checkpoints: z.int(),
  first_broken: z.object({ seq: z.int(), problem: z.string() }).nullable(),
  problems: z.array(z.string()),
  warnings: z.array(z.string()),
  acknowledged: z.int(),
  signed_through: z.int(),
});

/** Text of an agent or a person: one line, and nothing in it is Markdown or HTML. */
const text = (value: unknown) =>
  safe(String(value)).replace(/[\\`*_{}[\]<>()#+!|&~]/g, "\\$&");
const table = (head: string[], rows: unknown[][]) =>
  [head, head.map(() => "---"), ...rows]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");
const time = (iso: string | null) =>
  iso ? text(iso.slice(0, 16).replace("T", " ")) : "";

/** Reads the whole log and follows its chain. The API says the same, but here we look ourselves. */
async function readLog(io: Io, use: (event: Event) => void) {
  const check = Check.parse(await io.call("GET", "/audit/verify"));
  const problems = [
    ...(check.first_broken
      ? [`event ${check.first_broken.seq}: ${check.first_broken.problem}`]
      : []),
    ...check.problems,
  ];
  if (!check.valid && !problems.length) problems.push("the API found a fault");
  let last = { seq: 0, hash: GENESIS_HASH };
  let first: string | null = null;
  let head = !check.head;
  let own: string | undefined;
  for (let after: number | null = 0; after !== null;) {
    const page = Page.parse(
      await io.call("GET", `/audit?limit=500&after=${after}`),
    );
    for (const event of page.events) {
      const { hash, ...rest } = event;
      if (
        event.seq !== last.seq + 1 ||
        event.prev_hash !== last.hash ||
        eventHash(rest) !== hash
      )
        own ??= `event ${event.seq} does not follow from the one before it`;
      if (event.seq === check.head?.seq && hash === check.head.hash)
        head = true;
      last = { seq: event.seq, hash };
      first ??= event.occurred_at;
      use(event);
    }
    after = page.next_after;
  }
  if (!head) own ??= "the log that we got ends before the one that was checked";
  return {
    problems: own ? [...problems, own] : problems,
    warnings: check.warnings,
    acknowledged: check.acknowledged,
    signed: check.signed_through,
    last,
    first,
  };
}

/**
 * `consent-layer report <new folder> [<first day> <last day>]`: evidence for an audit. A summary to
 * read, and the events behind it with their hash chain, without the details (whom an agent wrote
 * to). Only reads. Days are in UTC.
 */
export async function report(
  io: Io,
  path: string,
  days?: { from: string; to: string },
): Promise<0 | 1> {
  const folder = resolve(path);
  try {
    mkdirSync(folder, { mode: 0o700 });
  } catch (err) {
    const exists = (err as NodeJS.ErrnoException).code === "EEXIST";
    io.print(
      `Nothing was written: ${safe(folder)} ${exists ? "is already there. Name a new folder" : "cannot be created"}.`,
    );
    return 1;
  }
  const discard = () => rmSync(folder, { recursive: true, force: true });
  process.once("exit", discard);
  try {
    const team = TeamView.parse(await io.call("GET", "/team"));
    const names = new Map(team.people.map((p) => [p.id, p.name]));
    const who = (e: Event) => {
      if (e.actor !== "user") return text(e.actor);
      const id =
        typeof e.payload.person === "string" ? e.payload.person : "owner";
      return text(names.get(id) ?? (id === "owner" ? "Owner" : id));
    };
    const counts = new Map<string, number>();
    const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
    const n = (key: string) => counts.get(key) ?? 0;
    const decided = new Map<string, { approved: number; denied: number }>();
    const changes: unknown[][] = [];
    let changed = 0;
    let events = 0;
    const file = join(folder, "events.jsonl");
    writeFileSync(file, "", { flag: "wx", mode: 0o600 });

    const log = await readLog(io, (e) => {
      const day = new Date(e.occurred_at).toISOString().slice(0, 10);
      if (days && (day < days.from || day > days.to)) return;
      events++;
      writeFileSync(file, `${JSON.stringify(e)}\n`, { flag: "a" });
      add(e.event_type);
      if (e.actor === "user") add(`${e.event_type} by a person`);
      if (e.event_type === "action.proposed") {
        add(`decision ${String(e.payload.decision)}`);
        if (e.payload.provenance === "untrusted_content") add("untrusted");
      }
      const yes =
        e.event_type === "action.approved" ||
        e.event_type === "action.approval_added";
      if (e.actor === "user" && (yes || e.event_type === "action.denied")) {
        const id =
          typeof e.payload.person === "string" ? e.payload.person : "owner";
        const own = decided.get(id) ?? { approved: 0, denied: 0 };
        own[yes ? "approved" : "denied"]++;
        decided.set(id, own);
      }
      if (
        /^(policies|gateway|kill_switch|tools|trust|team|settings|audit|data)\./.test(
          e.event_type,
        ) &&
        ++changed <= MAX_LISTED
      )
        changes.push([e.seq, time(e.occurred_at), text(e.event_type), who(e)]);
    });

    const faulty = log.problems.length > 0;
    // To acknowledge a problem says that you know of it, and not that the events are there.
    const whole = !faulty && log.acknowledged === 0;
    const parts = [
      `# Consent Layer: report for an audit`,
      [
        `- Team: ${team.name === null ? "none, one person" : text(team.name)}`,
        `- Period: ${days ? `${days.from} to ${days.to}` : "everything"} (days in UTC)`,
        `- Events in this period: ${events}, in \`events.jsonl\``,
      ].join("\n"),
      `## Is the log complete?`,
      faulty
        ? `**The audit log did NOT pass its check.** Events are missing, or somebody changed them. Do not use this report as evidence before you know why.`
        : whole
          ? `The audit log is complete. This program read all ${log.last.seq} events since the first one (${time(log.first)}), and each one follows from the one before it.`
          : `**Events can be missing.** The check found a problem, and the owner acknowledged it at the time below. That says that the owner knows of it. It does not bring anything back.`,
      faulty
        ? ""
        : `Signed up to event ${log.signed}. Events after it, not signed yet: ${log.last.seq - log.signed}. Consent Layer signs the log after 100 events or 5 minutes. If somebody cut off newer events before that, this check cannot see it.`,
      [...log.problems, ...log.warnings]
        .map((it) => `- ${text(it)}`)
        .join("\n"),
      `Last event: ${log.last.seq}, hash \`${text(log.last.hash)}\`.`,
      `## The calls of your agents`,
      table(
        ["What", "Count"],
        [
          ["Calls that an agent asked for", n("action.proposed")],
          ["Allowed by the rules", n("decision ALLOW")],
          ["Allowed after a delay, with time to cancel", n("decision DELAY")],
          ["A person was asked", n("decision ASK")],
          ["Blocked by the rules", n("decision DENY")],
          ["Content asked for it, not a person", n("untrusted")],
          ["Approved by a person", n("action.approved by a person")],
          ["Denied by a person", n("action.denied by a person")],
          ["Nobody answered in time", n("action.expired")],
          ["Cancelled before it ran", n("action.cancelled")],
          ["Failed", n("action.failed")],
        ],
      ),
      `## People`,
      table(
        ["Name", "Role", "Added", "Left", "Approvals", "Denials"],
        team.people.map((p) => [
          text(p.name),
          text(p.role),
          time(p.added_at),
          time(p.removed_at),
          decided.get(p.id)?.approved ?? 0,
          decided.get(p.id)?.denied ?? 0,
        ]),
      ),
      `Roles are those of today. Each change of a role is in the next table.`,
      `## Changes of the rules, the people and the settings`,
      changes.length
        ? table(["Event", "Time (UTC)", "What", "Who"], changes)
        : "None in this period.",
      changed > MAX_LISTED
        ? `And ${changed - MAX_LISTED} more in \`events.jsonl\`.`
        : "",
      `## What this can show`,
      table(
        ["Rule", "What the log shows", "Events", "What it does not show"],
        COMPLIANCE.map((it) => [it.rule, it.shows, `\`${it.events}\``, it.not]),
      ),
      `This is evidence for a person who judges it. It is no certificate and no legal advice. How to check \`events.jsonl\` without Consent Layer: docs/compliance.md.`,
    ];
    writeFileSync(
      join(folder, "report.md"),
      `${parts.filter(Boolean).join("\n\n")}\n`,
      { flag: "wx", mode: 0o600 },
    );
    io.print(`Written to ${safe(folder)}: report.md and events.jsonl.`);
    io.print(
      faulty
        ? "The audit log did NOT pass its check. The report says why."
        : whole
          ? "The audit log is complete."
          : "Events can be missing: the owner acknowledged a problem of the audit log. The report says which.",
    );
    process.off("exit", discard);
    return whole ? 0 : 1;
  } catch (err) {
    process.off("exit", discard);
    discard();
    throw err;
  }
}
