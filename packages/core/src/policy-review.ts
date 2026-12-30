/** Shared by the phone and terminal. Keep Node and the server schemas out of the browser. */
import { canonicalJson } from "./canonical-json.js";
import { codePoints, safe } from "./describe.js";
import type { Manifest, Risk, Undo } from "./manifest.js";
import filesystem from "./manifests/filesystem.json" with { type: "json" };
import github from "./manifests/github.json" with { type: "json" };
import gmail from "./manifests/gmail.json" with { type: "json" };
import slack from "./manifests/slack.json" with { type: "json" };
import tilo from "./manifests/tilo.json" with { type: "json" };
import type { PolicySet } from "./policy-set.js";
import type { Policy, Limit } from "./policy.js";
import { riskByName } from "./tool-name.js";

export const policyMessage = ({
  policies,
  limits,
  manifests = [],
  aliases = {},
}: PolicySet) =>
  canonicalJson({
    policies,
    limits,
    // Only if there are any: a set without them has the hash that it always had.
    ...(manifests.length > 0 ? { manifests } : {}),
    ...(Object.keys(aliases).length > 0 ? { aliases } : {}),
  });

export function gatewayMessage({
  id,
  confirmed,
  first_seen_at,
  last_seen_at,
}: {
  id: string;
  confirmed: boolean;
  first_seen_at: string;
  last_seen_at: string;
}): string {
  return canonicalJson({ id, confirmed, first_seen_at, last_seen_at });
}

export interface PolicyChange<T> {
  item: T;
  /** "now": stricter, already in force while pending. "on_confirm": looser, waits for you. */
  applies: "now" | "on_confirm";
}

export interface PolicySetDiff {
  added_policies: PolicyChange<Policy>[];
  removed_policies: PolicyChange<Policy>[];
  added_limits: PolicyChange<Limit>[];
  removed_limits: PolicyChange<Limit>[];
  added_manifests: PolicyChange<Manifest>[];
  removed_manifests: PolicyChange<Manifest>[];
  added_aliases: PolicyChange<Alias>[];
  removed_aliases: PolicyChange<Alias>[];
}
/** The tool `from` gets the manifest `to`. */
export interface Alias {
  from: string;
  to: string;
}
const aliasesOf = ({ aliases = {} }: PolicySet): Alias[] =>
  Object.entries(aliases).map(([from, to]) => ({ from, to }));

/** What confirming `next` would change relative to `active`, for review. A changed item is removed + added. */
export function diffPolicySets(
  active: PolicySet,
  next: PolicySet,
): PolicySetDiff {
  const missing = <T>(from: T[], to: T[]) => {
    const keys = new Set(to.map(canonicalJson));
    return from.filter((item) => !keys.has(canonicalJson(item)));
  };
  const onConfirm = <T>(items: T[]) =>
    items.map((item) => ({ item, applies: "on_confirm" as const }));
  const [had, has] = [active.manifests ?? [], next.manifests ?? []];
  const [hadNames, hasNames] = [aliasesOf(active), aliasesOf(next)];
  return {
    added_manifests: onConfirm(missing(has, had)),
    removed_manifests: onConfirm(missing(had, has)),
    added_aliases: onConfirm(missing(hasNames, hadNames)),
    removed_aliases: onConfirm(missing(hadNames, hasNames)),
    added_policies: missing(next.policies, active.policies).map((item) => ({
      item,
      applies: item.effect === "delay" ? "on_confirm" : "now",
    })),
    removed_policies: missing(active.policies, next.policies).map((item) => ({
      item,
      applies: item.effect === "delay" ? "now" : "on_confirm",
    })),
    added_limits: missing(next.limits, active.limits).map((item) => ({
      item,
      applies: "now",
    })),
    removed_limits: missing(active.limits, next.limits).map((item) => ({
      item,
      applies: "on_confirm",
    })),
  };
}

// Make invisible characters visible and distinguish a literal code-point marker from the real character.
const ruleText = (value: string, max: number) =>
  safe(codePoints(value.slice(0, max).replaceAll("<", "<U+003C>")), Infinity);

const applies = (a: "now" | "on_confirm") =>
  a === "now" ? "applies now" : "applies on confirm";

function describePolicy(sign: string, p: Policy, when?: string): string[] {
  return [
    `  ${sign} ${safe(p.effect)} policy "${safe(p.id, 64)}" on ${safe(p.action)}${when ? `  (${when})` : ""}`,
    ...p.when.map(
      (c) =>
        `      when ${ruleText(c.param, 64)} ${safe(c.op, 64)} ${typeof c.value === "number" ? c.value : `"${ruleText(c.value, 256)}"`}`,
    ),
    ...(p.people ? [`      ${p.people} different people must approve`] : []),
    ...(p.reason ? [`      reason: ${ruleText(p.reason, 200)}`] : []),
  ];
}

function describeLimit(sign: string, l: Limit, when?: string): string {
  const what =
    "items" in l
      ? `at most ${l.max} values across ${l.items.map((name) => ruleText(name, 64)).join(", ")}`
      : "sum" in l
        ? `"${ruleText(l.sum, 64)}" totals at most ${l.max} per ${safe(l.per, 64)}`
        : `at most ${l.max} per ${safe(l.per, 64)}`;
  return `  ${sign} limit "${safe(l.id, 64)}" on ${safe(l.action)}: ${what}${when ? `  (${when})` : ""}`;
}

const OURS = new Map(
  [...filesystem, ...github, ...gmail, ...slack, ...tilo].map((m) => [
    m.action,
    m.risk,
  ]),
);

/** A line if the manifest gives the tool less risk than it has without it. */
function lowers(tool: string, risk: Risk | undefined): string[] {
  const dot = tool.indexOf(".");
  const usual =
    OURS.get(tool) ?? riskByName(tool.slice(0, dot), tool.slice(dot + 1));
  if (risk === undefined) return [];
  if (risk < usual)
    return [
      `      LOWERS THE RISK: without this, Consent Layer gives the tool risk ${usual}`,
    ];
  // manifestForCall(): an address can carry data out. A manifest of yours turns that rule off.
  return risk < 2 && !OURS.has(tool)
    ? [
        "      LOWERS THE RISK of a call that names a web address: without this, such a call is risk 2",
      ]
    : [];
}

function describeManifest(sign: string, m: Manifest, when?: string): string[] {
  const shown = (m.params_preview ?? []).map((name) => ruleText(name, 64));
  return [
    `  ${sign} manifest for ${safe(m.action)}: risk ${m.risk}, ${m.external ? "reaches others" : "stays on this computer or account"}, ${m.reversible ? "can be undone" : "cannot be undone"}${when ? `  (${when})` : ""}`,
    ...(sign === "-" ? [] : lowers(m.action, m.risk)),
    `      affects: ${m.affects.join(", ") || "nothing"}${m.undo_window_sec === undefined ? "" : `; undo window ${m.undo_window_sec} s`}${m.manifest_version ? `; version ${m.manifest_version}` : ""}`,
    `      shows in logs: ${shown.join(", ") || "no parameters"}`,
    ...(m.undo ? [`      to undo it: ${describeUndo(m.undo)}`] : []),
    `      says: ${ruleText(m.description, 500)}`,
  ];
}

/** `untrash (id = the call's id, draft = the answer's id, folder = "INBOX")`. */
function describeUndo({ tool, params }: Undo): string {
  const from = (source: Undo["params"][string]) =>
    "param" in source
      ? `the call's ${ruleText(source.param, 64)}`
      : "result" in source
        ? `the answer's ${ruleText(source.result, 200)}`
        : typeof source.value === "string"
          ? ruleText(JSON.stringify(source.value), 1000)
          : String(source.value);
  const given = Object.entries(params).map(
    ([name, source]) => `${ruleText(name, 64)} = ${from(source)}`,
  );
  return `${ruleText(tool, 200)} (${given.join(", ") || "no parameters"})`;
}

const describeAlias = (
  sign: string,
  { from, to }: Alias,
  { manifests = [] }: PolicySet,
  when?: string,
) => [
  `  ${sign} the tool ${ruleText(from, 400)} uses the manifest for ${safe(to)}${when ? `  (${when})` : ""}`,
  ...(sign === "-"
    ? []
    : lowers(
        from,
        manifests.find((m) => m.action === to)?.risk ??
          (OURS.get(to) as Risk | undefined),
      )),
];

const STRICTER = "applies on confirm, until then only where it is stricter";

export function reviewLines(r: PolicySet, diff: PolicySetDiff) {
  const rules = [
    ...r.policies.flatMap((p) => describePolicy("·", p)),
    ...r.limits.map((l) => describeLimit("·", l)),
    ...(r.manifests ?? []).flatMap((m) => describeManifest("·", m)),
    ...aliasesOf(r).flatMap((a) => describeAlias("·", a, r)),
  ];
  const items = [
    ...diff.added_policies.flatMap((c) =>
      describePolicy("+", c.item, applies(c.applies)),
    ),
    ...diff.removed_policies.flatMap((c) =>
      describePolicy("-", c.item, applies(c.applies)),
    ),
    ...diff.added_limits.map((c) =>
      describeLimit("+", c.item, applies(c.applies)),
    ),
    ...diff.removed_limits.map((c) =>
      describeLimit("-", c.item, applies(c.applies)),
    ),
    ...diff.removed_manifests.flatMap((c) =>
      describeManifest("-", c.item, applies(c.applies)),
    ),
    ...diff.added_manifests.flatMap((c) =>
      describeManifest("+", c.item, STRICTER),
    ),
    ...diff.removed_aliases.flatMap((c) =>
      describeAlias("-", c.item, r, applies(c.applies)),
    ),
    ...diff.added_aliases.flatMap((c) =>
      describeAlias("+", c.item, r, STRICTER),
    ),
  ];
  return { rules, changes: items };
}
