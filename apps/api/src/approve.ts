/**
 * The trusted display, in the terminal: `pnpm consent:approve | deny | cancel | kill-switch |
 * revisions | gateways | tools | trust | team | audit | export | erase`. Shows exactly what you are deciding (every field through forTerminal), then asks you
 * to type the operation's word. Anything else, or no terminal, sends nothing. It signs with the
 * approver key, so run it from your own shell, never one an agent controls.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  ABORTED_EXIT,
  PromptAborted,
  askLine,
  stopOnCtrlC,
  ASKED_BY_WORDS,
  type ActionShown,
  EMPTY_POLICY_SET,
  EffectivePoliciesSchema,
  HOOK_APPROVED,
  stillNeeded,
  KillSwitchResponseSchema,
  type PolicySet,
  type PolicySetDiff,
  type RevisionView,
  STATUS_WORDS,
  RevisionViewSchema,
  TOO_LARGE,
  ToolReviewViewSchema,
  Ulid,
  approverSecretFile,
  serviceSecretFile,
  consentCommand,
  describeAction,
  describeHeader,
  describeParams,
  describePreview,
  describeToolReview,
  diffPolicySets,
  forTerminal,
  gatewayHash,
  heldParamsHash,
  inPackage,
  isEntry,
  keyDirectory,
  policySetHash,
  projectDirectory,
  readKeyFile,
  row,
  safe,
  tooLargeToReview,
  toolReviewHash,
  when,
  words,
  TRUST_APPROVALS,
  TrustViewSchema,
  describeTrust,
  trustHash,
} from "@consent-layer/core";
import { reviewLines } from "@consent-layer/core/policy-review";
import { z } from "zod";
import { ApiError, approverClient } from "./approver-client.js";
import { cliEnv } from "./cli-env.js";
import { exportData } from "./export-data.js";
import { report } from "./report.js";
import {
  NOBODY,
  type Person,
  memberByEmail,
  leftByEmail,
  readTeam,
} from "./member.js";
import { CompileRequest, CompileResponse, reviewJson } from "./policy-draft.js";
import { preparePolicySave, readPolicyFile } from "./policy-file.js";

export type Call = ReturnType<typeof approverClient>;
export interface Io {
  call: Call;
  ask(question: string): Promise<string>;
  print(line: string): void;
  /** stdin is a terminal. Without one nothing is ever confirmed. */
  interactive: boolean;
}
type Exit = 0 | 1 | 2 | typeof ABORTED_EXIT;
/** approve and deny answer a waiting action; cancel undoes a scheduled one before it runs. */
type Op = "approve" | "deny" | "cancel";
/** The status each operation acts on. */
const ACTS_ON: Record<Op, "pending_approval" | "staged"> = {
  approve: "pending_approval",
  deny: "pending_approval",
  cancel: "staged",
};

/** Who approved it so far, if one person is not enough. */
const Approvals = z.object({
  needed: z.int().positive(),
  by: z.array(z.string()),
  you: z.boolean(),
});
const WithApprovals = z.object({ approvals: Approvals });

const ActionShownSchema = z
  .object({
    id: z.string(),
    hook: z.boolean().optional(),
    agent: z.string(),
    server: z.string(),
    tool: z.string(),
    action: z.string(),
    risk: z.int().min(0).max(3),
    provenance: z.string(),
    provenance_detail: z.string().nullable(),
    decision: z.string(),
    rule_id: z.string(),
    reason: z.string(),
    status: z.string(),
    status_reason: z.string().nullable(),
    summary: z.string().nullish(),
    params_preview: z.unknown(),
    created_at: z.string().nullable(),
    execute_at: z.string().nullable(),
    expires_at: z.string().nullable(),
    approvals: Approvals.optional(),
  })
  .loose() satisfies z.ZodType<ActionShown>;

/** A revision as the API sends it. Its `diff` is not used: the CLI works the changes out itself. */
const RevisionFetchedSchema = RevisionViewSchema.extend({
  diff: z.unknown().optional(),
});
const matchesHash = (r: RevisionView) => policySetHash(r) === r.content_hash;

/** A held action's params, decrypted by the API, known credential formats masked. */
const ParamsSchema = z.discriminatedUnion("held", [
  z.object({ held: z.literal(false) }),
  z.object({
    held: z.literal(true),
    params: z.record(z.string(), z.unknown()),
    secrets_files: z.array(z.string()).optional(),
    omitted: z.int().positive().optional(),
  }),
]);

const GatewayShownSchema = z.object({
  id: z.string(),
  confirmed: z.boolean(),
  confirmed_at: z.string().nullable(),
  first_seen_at: z.string(),
  last_seen_at: z.string(),
});
type GatewayShown = z.infer<typeof GatewayShownSchema>;

/** Longest line or question printed, after each field's own cap. */
const LINE_MAX = 2_000;
const NO_TERMINAL =
  "No terminal: nothing was sent. Run this in your own terminal.";

export const confirms = (word: string, answer: string) =>
  answer.trim().toLowerCase() === word;

/** Asks for the word. Without a terminal, or with any other answer, says so and returns false. */
async function typed(
  io: Io,
  word: string,
  question: string,
  declined: string,
): Promise<boolean> {
  if (!io.interactive) {
    io.print(NO_TERMINAL);
    return false;
  }
  if (confirms(word, await io.ask(question))) return true;
  io.print(declined);
  return false;
}

/**
 * A revision: its own rules, every one (checked against its hash by the caller), then what
 * confirming it changes against the confirmed revision `against` (both worked out here from
 * hash-checked content, never the API's word for it).
 */
export function describeRevision(
  r: RevisionView,
  diff: PolicySetDiff,
  against: string | null,
): string[] {
  const { rules, changes: items } = reviewLines(r, diff);
  return [
    row("Revision", safe(r.id)),
    row("Status", safe(r.status)),
    row("From", `gateway ${safe(r.proposed_by, 64)}`),
    row("Created", when(r.created_at)),
    row("Hash", safe(r.content_hash)),
    `Its rules (${r.policies.length} policies, ${r.limits.length} limits, ${r.manifests?.length ?? 0} manifests, ${Object.keys(r.aliases ?? {}).length} aliases; they match its hash):`,
    ...(rules.length ? rules : ["  None."]),
    `Changes against ${against ? `the confirmed revision ${safe(against, 64)}` : "nothing confirmed yet"}, worked out here (applies now: already in force while pending; applies on confirm: waits for you):`,
    ...(items.length ? items : ["  None."]),
  ];
}

export const describeGateway = (g: GatewayShown): string[] => [
  `${safe(g.id, 64)}  ${g.confirmed ? "confirmed" : "not confirmed"}  first seen ${when(g.first_seen_at)}  last seen ${when(g.last_seen_at)}`,
];

// --- commands -----------------------------------------------------------------------------------

const PAGE = 200;

async function listHeld(io: Io, op: Op, after?: string): Promise<Exit> {
  const actions = z
    .array(ActionShownSchema)
    .parse(
      await io.call(
        "GET",
        `/actions?status=${ACTS_ON[op]}&limit=${PAGE}${after ? `&after=${after}` : ""}`,
      ),
    );
  if (actions.length === 0) {
    io.print(
      op === "cancel"
        ? "Nothing is scheduled."
        : "Nothing is waiting for approval.",
    );
    return 0;
  }
  for (const a of actions)
    io.print(
      `${safe(a.id, 64)}  ${safe(a.action)}  risk ${a.risk}  ${words(ASKED_BY_WORDS, a.provenance)}  ${op === "cancel" ? `${a.hook ? "retry after" : "runs"} ${when(a.execute_at)}` : `expires ${when(a.expires_at)}`}`,
    );
  io.print(`Review one with: ${consentCommand(op)} <id>`);
  const last = actions.at(-1);
  if (actions.length === PAGE && last && isId(last.id))
    io.print(
      `Showing ${PAGE}; there may be more: ${consentCommand(op)} --after ${last.id}`,
    );
  return 0;
}

async function decideAction(
  io: Io,
  op: Op,
  id: string,
  full: boolean,
): Promise<Exit> {
  const a = ActionShownSchema.parse(await io.call("GET", `/actions/${id}`));
  if (a.id !== id) {
    io.print("The API returned a different action. Nothing was sent.");
    return 1;
  }
  if (a.status !== ACTS_ON[op]) {
    for (const line of describeAction(a)) io.print(line);
    io.print(`Nothing to ${op}: it is ${words(STATUS_WORDS, a.status)}.`);
    if (op === "cancel" && a.status === "pending_approval")
      io.print(`To stop it, deny it: ${consentCommand("deny")} ${id}`);
    return 1;
  }
  for (const line of describeHeader(a)) io.print(line);
  if (op === "approve" && a.approvals?.you) {
    io.print(stillNeeded(a.approvals));
    return 1;
  }
  const held = ParamsSchema.parse(
    await io.call("GET", `/actions/${id}/params`),
  );
  const shown = held.held
    ? describeParams(
        held.params,
        held.secrets_files ?? [],
        full,
        undefined,
        held.omitted,
      )
    : [
        "Its params are gone (it has just ended); the redacted preview:",
        ...describePreview(a.params_preview),
      ];
  for (const line of shown) io.print(line);
  // What cannot be shown in full cannot be approved (the API refuses too); deny still works.
  if (
    op === "approve" &&
    held.held &&
    (held.omitted || tooLargeToReview(held.params))
  ) {
    io.print(TOO_LARGE);
    return 1;
  }
  const hash =
    op === "approve" && held.held ? heldParamsHash(held.params) : null;
  if (op === "approve" && !hash) {
    io.print("Cannot verify the full action. Open it again and review it.");
    return 1;
  }
  const ok = await typed(
    io,
    op,
    op === "cancel"
      ? `Type "cancel" to cancel it; anything else leaves it scheduled: `
      : `Type "${op}" to ${op} it; anything else leaves it waiting: `,
    {
      approve: "Not approved. Nothing was sent.",
      deny: "Not denied. Nothing was sent.",
      cancel: a.hook
        ? `Not cancelled. Claude Code can retry after ${when(a.execute_at)}.`
        : `Not cancelled. Nothing was sent: it still runs ${when(a.execute_at)}.`,
    }[op],
  );
  if (!ok) return 1;
  const reply = await io.call(
    "POST",
    `/actions/${id}/${op}`,
    hash ? { content_hash: hash } : undefined,
  );
  const more = WithApprovals.safeParse(reply);
  if (op === "approve" && more.success) {
    io.print(stillNeeded(more.data.approvals));
    return 0;
  }
  io.print(
    {
      approve: a.hook ? HOOK_APPROVED : "Approved: it runs now.",
      deny: "Denied: it will not run.",
      cancel: "Cancelled: it will not run.",
    }[op],
  );
  const offer = z.object({ trust_offer: Ulid }).safeParse(reply);
  if (offer.success)
    io.print(
      `You always approve such calls. If you do not want to be asked about them, read this: ${consentCommand("trust")} ${offer.data.trust_offer}`,
    );
  return 0;
}

async function killSwitch(
  io: Io,
  want: "status" | "on" | "off",
): Promise<Exit> {
  if (want === "on") {
    const r = KillSwitchResponseSchema.parse(
      await io.call("POST", "/kill-switch", { on: true }),
    );
    io.print(
      `Kill switch on: ${r.cancelled} held action(s) cancelled, ${r.failed} due action(s) stopped.`,
    );
    return 0;
  }
  const { kill_switch: on } = z
    .object({ kill_switch: z.boolean() })
    .parse(await io.call("GET", "/kill-switch"));
  if (want === "status" || !on) {
    io.print(
      want === "status"
        ? `Kill switch: ${on ? "on" : "off"}`
        : "The kill switch is already off.",
    );
    return 0;
  }
  const ok = await typed(
    io,
    "off",
    'Type "off" to turn the kill switch off (nothing it cancelled comes back): ',
    "Still on. Nothing was sent.",
  );
  if (!ok) return 1;
  await io.call("POST", "/kill-switch", { on: false });
  io.print("Kill switch off: agents can act again.");
  return 0;
}

/** What the API sends without a `limit`. */
const REVISIONS_SHOWN = 50;

async function revisions(
  io: Io,
  id?: string,
  op?: "confirm" | "reject",
): Promise<Exit> {
  if (!id) {
    const rows = z
      .array(RevisionViewSchema)
      .parse(await io.call("GET", "/policies/revisions"));
    if (rows.length === 0) io.print("No policy revisions.");
    for (const r of rows)
      io.print(
        `${safe(r.id)}  ${safe(r.status)}  from gateway ${safe(r.proposed_by, 64)}  ${when(r.created_at)}`,
      );
    if (rows.length === REVISIONS_SHOWN)
      io.print(
        `These are the ${REVISIONS_SHOWN} newest. To see an older one, name its id.`,
      );
    return 0;
  }
  const r = RevisionFetchedSchema.parse(
    await io.call("GET", `/policies/revisions/${id}`),
  );
  // The hash you confirm must be the content you are shown: check it before showing anything.
  if (r.id !== id || !matchesHash(r)) {
    io.print(
      "This revision's content does not match its hash: nothing shown, nothing sent.",
    );
    return 1;
  }
  // What confirming it changes, worked out here against the confirmed revision's own
  // hash-checked content: the API's diff is not taken on trust.
  const { confirmed_revision: against } = EffectivePoliciesSchema.parse(
    await io.call("GET", "/policies/effective"),
  );
  let active: PolicySet = EMPTY_POLICY_SET;
  if (against === r.id) active = r;
  else if (against) {
    const c = RevisionFetchedSchema.parse(
      await io.call("GET", `/policies/revisions/${against}`),
    );
    if (c.id !== against || !matchesHash(c)) {
      io.print(
        "The confirmed revision's content does not match its hash: nothing shown, nothing sent.",
      );
      return 1;
    }
    active = c;
  }
  const diff = diffPolicySets(active, r);
  for (const line of describeRevision(r, diff, against)) io.print(line);
  if (!op) return 0;
  if (r.status !== "pending") {
    io.print(`Nothing to ${op}: it is ${safe(r.status)}.`);
    return 1;
  }
  const ok =
    op === "confirm"
      ? await typed(
          io,
          "confirm",
          'Type "confirm" to confirm exactly this revision; anything else changes nothing: ',
          "Not confirmed. Nothing was sent.",
        )
      : await typed(
          io,
          "reject",
          'Type "reject" to dismiss it (its denies and limits stop applying): ',
          "Not rejected. Nothing was sent.",
        );
  if (!ok) return 1;
  const more = WithApprovals.safeParse(
    await io.call("POST", `/policies/revisions/${id}/${op}`, {
      content_hash: r.content_hash,
      against,
    }),
  );
  if (more.success) {
    io.print(stillNeeded(more.data.approvals, "rules"));
    return 0;
  }
  io.print(
    op === "confirm"
      ? "Confirmed: these rules are in force now."
      : "Rejected: its rules no longer apply.",
  );
  return 0;
}

const TOOLS_PAGE = 100;
async function tools(
  io: Io,
  id?: string,
  op?: "confirm",
  after?: string,
): Promise<Exit> {
  if (!id) {
    const rows = z
      .array(
        z.object({
          id: Ulid,
          server: z.string(),
          created_at: z.string(),
          tools: z.int(),
        }),
      )
      .parse(
        await io.call(
          "GET",
          `/tools/reviews?limit=${TOOLS_PAGE}${after ? `&after=${after}` : ""}`,
        ),
      );
    if (rows.length === 0) io.print("No tools need your review.");
    for (const r of rows)
      io.print(
        `${r.id}  server "${safe(r.server)}"  ${r.tools} new or changed  ${when(r.created_at)}`,
      );
    if (rows.length > 0)
      io.print(`Read one with ${consentCommand("tools")} <id>.`);
    if (rows.length === TOOLS_PAGE)
      io.print(
        `Showing ${TOOLS_PAGE}; there may be more: ${consentCommand("tools")} --after ${rows.at(-1)!.id}`,
      );
    return 0;
  }
  const r = ToolReviewViewSchema.parse(
    await io.call("GET", `/tools/reviews/${id}`),
  );
  if (r.id !== id || toolReviewHash(r) !== r.content_hash) {
    io.print(
      "This review's content does not match its hash: nothing shown, nothing sent.",
    );
    return 1;
  }
  for (const line of describeToolReview(r)) io.print(line);
  if (!op) {
    io.print("");
    io.print(
      `If you trust these texts, run ${consentCommand("tools")} ${id} confirm. Agents then see them, and your rules decide on the calls.`,
    );
    return 0;
  }
  const ok = await typed(
    io,
    "confirm",
    'Type "confirm" to let agents see exactly these texts; anything else changes nothing: ',
    "Not confirmed. Nothing was sent.",
  );
  if (!ok) return 1;
  await io.call("POST", `/tools/reviews/${id}/confirm`, {
    content_hash: r.content_hash,
  });
  io.print("Confirmed: your rules decide on calls of these tools now.");
  return 0;
}

const TRUST_PAGE = 100;

/** Kinds of calls that you always approve: the list, one in full, and your confirmation or reset. */
async function trust(
  io: Io,
  id?: string,
  op?: "confirm" | "reset",
  after?: string,
): Promise<Exit> {
  if (!id) {
    const rows = z
      .array(TrustViewSchema)
      .parse(
        await io.call(
          "GET",
          `/trust?limit=${TRUST_PAGE}${after ? `&after=${after}` : ""}`,
        ),
      );
    if (rows.length === 0)
      io.print(
        `Nothing yet. After you approve the same kind of call ${TRUST_APPROVALS} times, it is here.`,
      );
    for (const r of rows)
      io.print(
        `${r.id}  ${r.confirmed_at ? "does not ask" : "asks"}  ${safe(r.server)}.${safe(r.tool)} for "${safe(r.agent)}" to ${safe(r.targets.join(", "))}  approved ${r.approvals} times`,
      );
    if (rows.length > 0)
      io.print(`Read one with ${consentCommand("trust")} <id>.`);
    if (rows.length === TRUST_PAGE)
      io.print(
        `Showing ${TRUST_PAGE}; there may be more: ${consentCommand("trust")} --after ${rows.at(-1)!.id}`,
      );
    return 0;
  }
  const r = TrustViewSchema.parse(await io.call("GET", `/trust/${id}`));
  if (r.id !== id || trustHash(r) !== r.content_hash) {
    io.print("This does not match its hash: nothing shown, nothing sent.");
    return 1;
  }
  for (const line of describeTrust(r)) io.print(line);
  if (!op) {
    io.print("");
    io.print(
      r.confirmed_at
        ? `To be asked again, run ${consentCommand("trust")} ${id} reset.`
        : `To not be asked, run ${consentCommand("trust")} ${id} confirm.`,
    );
    return 0;
  }
  if (op === "confirm") {
    const ok = await typed(
      io,
      "confirm",
      'Type "confirm" to not be asked about exactly these calls; anything else changes nothing: ',
      "Not confirmed. Nothing was sent.",
    );
    if (!ok) return 1;
    await io.call("POST", `/trust/${id}/confirm`, {
      content_hash: r.content_hash,
    });
    io.print("Confirmed: such calls wait for their undo window, not for you.");
    return 0;
  }
  const ok = await typed(
    io,
    "reset",
    'Type "reset" to be asked about these calls again: ',
    "Not reset. Nothing was sent.",
  );
  if (!ok) return 1;
  const { cancelled, failed } = z
    .object({ cancelled: z.int(), failed: z.int() })
    .parse(await io.call("POST", `/trust/${id}/reset`));
  io.print(
    `Reset: you are asked again. ${cancelled + failed} waiting call(s) stopped.`,
  );
  return 0;
}

/** What each role may do, for the person who gives it. */
const ROLES = {
  admin: "approves actions, and confirms rules, tools, gateways and trust",
  approver: "approves and denies actions, and can stop everything",
  auditor: "only reads",
} as const;
type MemberRole = keyof typeof ROLES;
const isRole = (s: string | undefined): s is MemberRole =>
  s !== undefined && Object.hasOwn(ROLES, s);
const onePerson = (p: Person) =>
  `${safe(p.name, 80).padEnd(20)}  ${safe(p.email ?? "", 254).padEnd(30)}  ${p.role.padEnd(8)}  ${p.phone ? "phone" : "no phone"}`;

async function showTeam(io: Io): Promise<Exit> {
  const { name, people } = await readTeam(io.call);
  if (name === null) {
    io.print(
      `There is no team: only you decide. To start one, run ${consentCommand("team start")} <name>`,
    );
    return 0;
  }
  io.print(`Team "${safe(name, 80)}"`);
  for (const person of people) io.print(onePerson(person));
  return 0;
}

async function startTeam(io: Io, name: string): Promise<Exit> {
  io.print(`A team "${safe(name, 80)}" on this installation.`);
  io.print(
    "The people whom you add see every action, with the addresses in it. You stay the owner, because you have the approver key.",
  );
  const ok = await typed(
    io,
    "start",
    'Type "start" to start it: ',
    "Not started. Nothing was sent.",
  );
  if (!ok) return 1;
  await io.call("POST", "/team", { name });
  io.print(
    `Started. Add a person: ${consentCommand("team add")} <email> <${Object.keys(ROLES).join("|")}> <name>`,
  );
  return 0;
}

async function addPerson(
  io: Io,
  email: string,
  role: MemberRole,
  name: string,
): Promise<Exit> {
  io.print(row("Name", safe(name, 80)));
  io.print(row("Email", safe(email, 254)));
  io.print(row("Role", `${role}: ${ROLES[role]}`));
  const ok = await typed(
    io,
    "add",
    'Type "add" to add this person: ',
    "Not added. Nothing was sent.",
  );
  if (!ok) return 1;
  await io.call("POST", "/team/members", { email, role, name });
  io.print(
    `Added. The person can do nothing yet. Next, with the person beside you, run ${consentCommand(`enroll ${role === "auditor" ? "" : "--phone "}--member`)} ${safe(email, 254)}`,
  );
  return 0;
}

/** Another role for a person, or none any more. */
async function changePerson(
  io: Io,
  email: string,
  role?: MemberRole,
): Promise<Exit> {
  const person = await memberByEmail(io.call, email);
  if (!person) {
    io.print(`${NOBODY} ${safe(email, 254)}.`);
    return 1;
  }
  io.print(onePerson(person));
  if (role) {
    io.print(`New role: ${role}: ${ROLES[role]}`);
    const ok = await typed(
      io,
      "change",
      'Type "change" to give this role: ',
      "Not changed. Nothing was sent.",
    );
    if (!ok) return 1;
    await io.call("POST", `/team/members/${person.id}/role`, { role });
    io.print("Changed. It counts for the next thing that the person does.");
    return 0;
  }
  const ok = await typed(
    io,
    "remove",
    'Type "remove" to remove this person (their passkeys and sessions go, and their approvals of waiting actions do not count): ',
    "Not removed. Nothing was sent.",
  );
  if (!ok) return 1;
  const gone = z
    .object({ passkeys: z.int(), sessions: z.int() })
    .parse(await io.call("POST", `/team/members/${person.id}/remove`));
  io.print(
    `Removed, with ${gone.passkeys} passkey(s) and ${gone.sessions} session(s). The audit log still names the person. ${consentCommand("team erase")} changes that.`,
  );
  return 0;
}

/** The name and the address of a person who left. */
async function erasePerson(io: Io, email: string): Promise<Exit> {
  const left = await leftByEmail(io.call, email);
  if (!left.length) {
    io.print(
      `Nobody who left has the address ${safe(email, 254)}. Remove a person before you erase them.`,
    );
    return 1;
  }
  for (const person of left) io.print(onePerson(person));
  io.print(
    "This erases the name and the address here and in the audit log. The log keeps what this person decided, under an id. You cannot undo it, and backups still have the name.",
  );
  const ok = await typed(
    io,
    "erase",
    'Type "erase" to erase this person: ',
    "Nothing was erased.",
  );
  if (!ok) return 1;
  for (const person of left)
    await io.call("POST", `/team/members/${person.id}/erase`);
  io.print("Erased.");
  return 0;
}

/** `team` and what comes after it. A name can have several words. */
function teamCommand(args: string[]): ((io: Io) => Promise<Exit>) | undefined {
  const [op, a, b] = args;
  const words = (from: number) => args.slice(from).join(" ").trim();
  if (op === undefined) return showTeam;
  if (op === "start" && words(1)) return (io) => startTeam(io, words(1));
  if (op === "add" && a && isRole(b) && words(3))
    return (io) => addPerson(io, a, b, words(3));
  if (op === "role" && a && isRole(b) && args.length === 3)
    return (io) => changePerson(io, a, b);
  if (op === "remove" && a && args.length === 2)
    return (io) => changePerson(io, a);
  if (op === "erase" && a && args.length === 2)
    return (io) => erasePerson(io, a);
  return undefined;
}

async function gateways(
  io: Io,
  id?: string,
  op?: "confirm" | "revoke",
): Promise<Exit> {
  const all = z
    .array(GatewayShownSchema)
    .parse(await io.call("GET", "/gateways"));
  if (!id || !op) {
    if (all.length === 0) io.print("No gateways yet.");
    for (const g of all) for (const line of describeGateway(g)) io.print(line);
    return 0;
  }
  const g = all.find((x) => x.id === id);
  if (!g) {
    io.print(`No gateway ${id}.`);
    return 1;
  }
  for (const line of describeGateway(g)) io.print(line);
  const review = { content_hash: gatewayHash(g) };
  if (op === "confirm") {
    const ok = await typed(
      io,
      "confirm",
      `Type "confirm" to let gateway ${id} share your limits: `,
      "Not confirmed. Nothing was sent.",
    );
    if (!ok) return 1;
    await io.call("POST", `/gateways/${id}/confirm`, review);
    io.print(`Confirmed: gateway ${id} shares your limits.`);
    return 0;
  }
  const ok = await typed(
    io,
    "revoke",
    `Type "revoke" to revoke gateway ${id} (its held actions are cancelled): `,
    "Not revoked. Nothing was sent.",
  );
  if (!ok) return 1;
  const r = z
    .object({ cancelled: z.int(), failed: z.int() })
    .loose()
    .parse(await io.call("POST", `/gateways/${id}/revoke`, review));
  io.print(
    `Revoked: ${r.cancelled} held action(s) cancelled, ${r.failed} due action(s) stopped.`,
  );
  return 0;
}

/** GET /audit/verify, the parts shown. */
const AuditReportSchema = z.object({
  valid: z.boolean(),
  events: z.int(),
  checkpoints: z.int(),
  first_broken: z.object({ seq: z.int(), problem: z.string() }).nullable(),
  problems: z.array(z.string()),
  anchor_problems: z.array(z.object({ id: z.string(), problem: z.string() })),
  warnings: z.array(z.string()),
});

/** Asks the API to recompute the hash chain and check every signed checkpoint. */
async function audit(io: Io): Promise<Exit> {
  const r = AuditReportSchema.parse(await io.call("GET", "/audit/verify"));
  const count = (n: number, what: string) =>
    `${n} ${what}${n === 1 ? "" : "s"}`;
  const size = `${count(r.events, "event")}, ${count(r.checkpoints, "signed checkpoint")}`;
  const problems = [
    ...(r.first_broken
      ? [
          `First broken link: event ${r.first_broken.seq}: ${r.first_broken.problem}`,
        ]
      : []),
    ...r.problems,
  ];
  const intact = r.valid && problems.length === 0;
  io.print(
    intact
      ? `Audit log intact: ${size}.`
      : `The audit log FAILED its check: ${size}.`,
  );
  for (const problem of problems) io.print(`  ${safe(problem, 600)}`);
  if (r.warnings.length > 0) io.print("Worth knowing:");
  for (const warning of r.warnings) io.print(`  ${safe(warning, 600)}`);
  if (!intact)
    io.print(
      "Something outside Consent Layer changed or removed events or checkpoints. Leave the database and the checkpoint log as they are (they are the evidence) and check who else can reach them.",
    );
  if (r.anchor_problems.length > 0)
    io.print(
      `If you know what happened to the checkpoint log (a crash, a full disk, a restored backup), run: ${consentCommand("audit")} acknowledge`,
    );
  return intact ? 0 : 1;
}

/** The most problems in one request. */
const ACKNOWLEDGE_MAX = 100;

/** Problems of the checkpoint log only. The audit log keeps that you saw them. */
async function acknowledge(io: Io): Promise<Exit> {
  const { anchor_problems: all } = AuditReportSchema.parse(
    await io.call("GET", "/audit/verify"),
  );
  if (all.length === 0) {
    io.print("The checkpoint log has no problem that you can acknowledge.");
    return 0;
  }
  const problems = all.slice(0, ACKNOWLEDGE_MAX);
  io.print("Problems of the checkpoint log:");
  for (const { problem } of problems) io.print(`  ${safe(problem, 600)}`);
  if (all.length > problems.length)
    io.print(
      `  and ${all.length - problems.length} more. Run this again for them.`,
    );
  io.print(
    "Somebody who removes events from the database leaves the same signs. Go on only if you know why they are there. The audit log then keeps them as known, and the check no longer fails because of them.",
  );
  if (
    !(await typed(
      io,
      "acknowledge",
      'Type "acknowledge": ',
      "Nothing was changed.",
    ))
  )
    return 1;
  const after = AuditReportSchema.parse(
    await io.call("POST", "/audit/acknowledge", {
      ids: problems.map((it) => it.id),
    }),
  );
  io.print(
    after.valid
      ? "Recorded. The audit log passes its check now."
      : `Recorded. The audit log still has other problems: run ${consentCommand("audit")}.`,
  );
  return after.valid ? 0 : 1;
}

const ErasedSchema = z.object({
  actions: z.int(),
  events: z.int(),
  waiting: z.int(),
  kept: z.int(),
});

/** POST /data/erase: `date` is the first day that keeps its details, or "all". */
async function erase(io: Io, date: string): Promise<Exit> {
  const before = date === "all" ? "now" : new Date(`${date}T00:00:00`);
  io.print(
    date === "all"
      ? "This erases the details of every finished action and of the whole audit log:"
      : `This erases the details of finished actions and audit events from before ${date}:`,
  );
  io.print(
    "addresses, previews of parameters, reasons and errors. You cannot undo it.",
  );
  io.print(
    "It stays visible which agent called which tool, when, and what was decided. The check of the audit log still works.",
  );
  const backups = join(keyDirectory(), "backups");
  if (existsSync(backups))
    io.print(
      `Your backups keep their details. If you do not want that, delete them: ${safe(backups)}`,
    );
  if (!(await typed(io, "erase", 'Type "erase": ', "Nothing was erased.")))
    return 1;
  const r = ErasedSchema.parse(
    await io.call("POST", "/data/erase", { before }),
  );
  io.print(`Erased: ${r.actions} actions, ${r.events} audit events.`);
  if (r.waiting > 0)
    io.print(
      `${r.waiting} actions are not finished and keep their details. Run this again when they are.`,
    );
  if (r.kept > 0)
    io.print(
      `${r.kept} audit events come from v0.2 or older. Their details are part of the chain, so they stay until you delete the whole database.`,
    );
  return 0;
}

async function compile(io: Io, file?: string): Promise<Exit> {
  if (!io.interactive) {
    io.print(NO_TERMINAL);
    return 1;
  }
  const destination = file ? readPolicyFile(file) : undefined;
  io.print(
    "The API sends your sentence to Anthropic. Leave out secrets and private data.",
  );
  const request = CompileRequest.safeParse({
    sentence: await io.ask("Which action do you want to block or delay? "),
  });
  if (!request.success) {
    io.print(
      "Enter one line of up to 1,000 characters without credentials. Nothing was sent.",
    );
    return 1;
  }
  io.print("Drafting the policy…");
  const draft = CompileResponse.safeParse(
    await io.call("POST", "/policies/compile", request.data),
  );
  if (!draft.success) {
    io.print(
      "The policy or its description was invalid. No policy was saved. Try again.",
    );
    return 1;
  }
  const { policy, read_back } = draft.data;
  for (const line of reviewJson(policy, 2).split("\n")) io.print(line);
  io.print(read_back);
  io.print(
    "Compare the action and parameter names with your tool. Only the listed conditions apply.",
  );
  if (
    policy.action === "gmail.send" &&
    policy.when.some((c) => c.param === "to") &&
    !policy.when.some((c) => c.param === "cc" || c.param === "bcc")
  )
    io.print('This rule does not check "cc" or "bcc".');
  if (!destination) {
    io.print(
      `No policy was saved. To save a rule, run ${consentCommand("compile --config")} <path>.`,
    );
    return 0;
  }
  const pending = preparePolicySave(destination, policy);
  io.print(`Add this rule to ${reviewJson(pending.path)}?`);
  io.print(
    policy.effect === "deny"
      ? "The gateway can block matching calls immediately after it reads the file."
      : "You must confirm the revision before the delay can apply.",
  );
  const save = await typed(
    io,
    "save",
    'Type "save" to add the rule: ',
    "No policy was saved.",
  );
  if (!save) return 1;
  pending.save();
  io.print(
    `Saved the rule to the file. Review the revision on your paired phone or with ${consentCommand("revisions")}.`,
  );
  return 0;
}

const USAGE = [
  "Usage:",
  `  ${consentCommand("approve")} [<action id> [--full] | --after <action id>]`,
  `  ${consentCommand("deny")} [<action id> [--full] | --after <action id>]`,
  `  ${consentCommand("cancel")} [<action id> [--full] | --after <action id>]`,
  `  ${consentCommand("kill-switch")} [status|on|off]`,
  `  ${consentCommand("revisions")} [<revision id> [confirm|reject]]`,
  `  ${consentCommand("gateways")} [<gateway id> confirm|revoke]`,
  `  ${consentCommand("tools")} [<review id> [confirm] | --after <review id>]`,
  `  ${consentCommand("trust")} [<id> [confirm|reset] | --after <id>]`,
  `  ${consentCommand("team")} [start <name> | add <email> <${Object.keys(ROLES).join("|")}> <name> | role <email> <role> | remove <email> | erase <email>]`,
  `  ${consentCommand("audit")} [acknowledge]`,
  `  ${consentCommand("export")} <new file>`,
  `  ${consentCommand("report")} <new folder> [<first day> <last day>, such as 2026-06-01 2026-06-30]`,
  `  ${consentCommand("erase")} <first day to keep, such as 2026-06-01> | all`,
  // Its Anthropic key comes from the API's environment, which the npm package does not set up.
  ...(inPackage
    ? []
    : [
        `  ${consentCommand("compile")} [--config <path to consent.config.json>]`,
      ]),
];
const isId = (s: string | undefined): s is string => Ulid.safeParse(s).success;

function reportCommand([folder, from, to, ...extra]: string[]) {
  if (!folder || extra.length) return undefined;
  if (from === undefined) return (io: Io) => report(io, folder);
  const day = z.iso.date();
  return to !== undefined &&
    day.safeParse(from).success &&
    day.safeParse(to).success &&
    from <= to
    ? (io: Io) => report(io, folder, { from, to })
    : undefined;
}

/** The command `argv` names, or undefined for a usage error. Ids are checked before any call. */
function command(argv: string[]): ((io: Io) => Promise<Exit>) | undefined {
  if (argv[0] === "team") return teamCommand(argv.slice(1));
  if (argv[0] === "report") return reportCommand(argv.slice(1));
  // --full (approve, deny and cancel with an id only): nothing in the params is cut.
  const full = argv.includes("--full");
  const [name, a, b, ...extra] = argv.filter((arg) => arg !== "--full");
  if (extra.length) return undefined;
  const onAction = name === "approve" || name === "deny" || name === "cancel";
  if (full && !(onAction && isId(a) && !b)) return undefined;
  switch (name) {
    case "audit":
      return a === undefined
        ? audit
        : a === "acknowledge" && b === undefined
          ? acknowledge
          : undefined;
    case "export":
      return a && b === undefined ? (io) => exportData(io, a) : undefined;
    case "erase":
      return b === undefined &&
        (a === "all" || z.iso.date().safeParse(a).success)
        ? (io) => erase(io, a!)
        : undefined;
    case "compile":
      if (a === undefined) return (io) => compile(io);
      return a === "--config" && b ? (io) => compile(io, b) : undefined;
    case "approve":
    case "deny":
    case "cancel":
      if (a === "--after")
        return isId(b) ? (io) => listHeld(io, name, b) : undefined;
      if (b !== undefined) return undefined;
      if (a === undefined) return (io) => listHeld(io, name);
      return isId(a) ? (io) => decideAction(io, name, a, full) : undefined;
    case "kill-switch":
      if (b !== undefined) return undefined;
      if (a === undefined || a === "status" || a === "on" || a === "off")
        return (io) => killSwitch(io, a ?? "status");
      return undefined;
    case "revisions":
      if (a === undefined) return (io) => revisions(io);
      if (!isId(a)) return undefined;
      if (b === undefined) return (io) => revisions(io, a);
      return b === "confirm" || b === "reject"
        ? (io) => revisions(io, a, b)
        : undefined;
    case "gateways":
      if (a === undefined) return (io) => gateways(io);
      return isId(a) && (b === "confirm" || b === "revoke")
        ? (io) => gateways(io, a, b)
        : undefined;
    case "tools":
      if (a === undefined) return (io) => tools(io);
      if (a === "--after")
        return isId(b) ? (io) => tools(io, undefined, undefined, b) : undefined;
      return isId(a) && (b === undefined || b === "confirm")
        ? (io) => tools(io, a, b)
        : undefined;
    case "trust":
      if (a === undefined) return (io) => trust(io);
      if (a === "--after")
        return isId(b) ? (io) => trust(io, undefined, undefined, b) : undefined;
      return isId(a) && (b === undefined || b === "confirm" || b === "reset")
        ? (io) => trust(io, a, b)
        : undefined;
    default:
      return undefined;
  }
}

/**
 * Runs one CLI command (argv after `approve.js`). 0 done, 1 refused or not confirmed, 2 usage,
 * 130 stopped at a prompt (Ctrl-C or EOF). A draft may already have reached the model.
 */
export async function run(argv: string[], io: Io): Promise<Exit> {
  // The last guard: every line and every question goes through forTerminal once more, so no
  // print path can skip it (each field was already made safe, with its own length cap). With
  // --full, a schema-bounded policy draft, a tool's definition or a kind of call no line is cut: the terminal
  // wraps it.
  const max =
    argv.includes("--full") ||
    ["compile", "tools", "trust"].includes(argv[0] ?? "")
      ? Number.POSITIVE_INFINITY
      : LINE_MAX;
  const guarded: Io = {
    ...io,
    print: (line) => io.print(forTerminal(line, max)),
    ask: (question) => io.ask(forTerminal(question, LINE_MAX)),
  };
  const chosen = command(argv);
  if (!chosen) {
    for (const line of USAGE) guarded.print(line);
    return 2;
  }
  try {
    return await chosen(guarded);
  } catch (err) {
    if (err instanceof PromptAborted) {
      guarded.print(
        argv[0] === "compile"
          ? "Stopped. No policy was saved."
          : "Stopped: nothing was sent.",
      );
      return ABORTED_EXIT;
    }
    guarded.print(
      err instanceof ApiError
        ? // An error of the API itself can come after the database made the change.
          err.httpStatus >= 500
          ? `The API failed: ${err.reason ?? err.message}. If you confirmed a change, it may have gone through. Look at its status before you try again.`
          : `Nothing changed: ${err.reason ?? err.message}`
        : forTerminal(err instanceof Error ? err.message : "Failed", 500),
    );
    return 1;
  }
}

/** The terminal command: `argv` is its name, then its arguments. */
export async function main(argv: string[]): Promise<void> {
  try {
    const api = approverClient(
      cliEnv(process.env, projectDirectory()).apiUrl,
      readKeyFile("CONSENT_APPROVER_SECRET_FILE", approverSecretFile()),
      readKeyFile("CONSENT_SERVICE_SECRET_FILE", serviceSecretFile()),
      // These two read or change the whole audit log.
      ["audit", "erase"].includes(argv[0]!) ? { timeoutMs: 120_000 } : {},
    );
    // Ctrl-C stops the whole run (exit 130); whether a POST was under way decides what it says.
    let posting = 0;
    const call: Call = async (method, path, body) => {
      if (method === "POST") posting++;
      try {
        return await api(method, path, body);
      } finally {
        if (method === "POST") posting--;
      }
    };
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const compiling = argv[0] === "compile";
    stopOnCtrlC(rl, {
      posting: () => posting > 0,
      print: (line) =>
        console.log(
          `\n${forTerminal(compiling ? "Stopped. No policy was saved." : line)}`,
        ),
      exit: (code) => process.exit(code),
    });
    try {
      process.exitCode = await run(argv, {
        call,
        ask: (q) => askLine(rl, q),
        print: (line) => console.log(line),
        interactive: Boolean(
          process.stdin.isTTY && (!compiling || process.stdout.isTTY),
        ),
      });
    } finally {
      rl.close();
    }
  } catch (err) {
    console.error(
      forTerminal(err instanceof Error ? err.message : "Failed", 500),
    );
    process.exitCode = 1;
  }
}

if (isEntry(import.meta.url)) await main(process.argv.slice(2));
