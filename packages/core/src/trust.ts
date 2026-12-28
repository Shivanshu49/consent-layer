/**
 * Learned trust: which calls are "the same kind" as one that you approved. A kind is narrow on
 * purpose. Everything that nobody can read, or that you would not see, has no kind: it always asks.
 */
import { createHash, createHmac } from "node:crypto";
import { derivedKey } from "./secrets.js";
import { isMine, openTargets, recipientsOf, valuesNamed } from "./summary.js";
import { ANYBODY, type TrustSubject, trustMessage } from "./trust-review.js";

const CHANNEL = /^(channel|conversation|chat)(id)?$/;
/** Other names for who or what gets it. We do not read them, so such a call always asks. */
const OTHER =
  /^(user|member|contact|person|people|customer|assignee|reviewer|phone|email|mail|address|destination|target|receiver|group|team|webhook|endpoint|host|domain|account|gist|project|board|workspace)(s|es|id|ids|name|names|number|numbers|address|addresses|url)?$/;
const MAX_TARGETS = 20;
const MAX_DEPTH = 8;
const MAX_PARAMETERS = 100;
/** What a display shows as it is. A name that it cannot show gets no trust. */
const PLAIN = /^[\x21-\x7e]{1,200}$/;
/** The same for the agent, the server and the tool. "Claude Code" has a space. */
const NAME = /^[\x20-\x7e]{1,200}$/;
const PARAMETER = /^[\w-]{1,64}$/;

/** Who or what gets it: undefined if there is nobody, or if we cannot tell who all are. */
function targetsOf(params: Record<string, unknown>): string[] | undefined {
  const { addresses, unread, more } = recipientsOf(params);
  if (unread > 0 || more || valuesNamed(params, OTHER).length > 0)
    return undefined;
  const one = (values: unknown[]) => (values.length === 1 ? values[0] : NaN);
  const targets: [string, unknown][] = addresses.map((it) => ["", it]);
  const channels = valuesNamed(params, CHANNEL);
  if (channels.length > 0) targets.push(["channel ", one(channels)]);
  const repo = valuesNamed(params, /^repo(sitory)?(name)?$/);
  const owner = valuesNamed(params, /^(repo)?owner$/);
  if (repo.length > 0) targets.push(["repository ", one(repo)]);
  if (owner.length > 0) targets.push(["owner ", one(owner)]);
  if (targets.length === 0 || targets.length > MAX_TARGETS) return undefined;
  const shown = targets.map(([word, value]) =>
    typeof value === "string" && PLAIN.test(value) ? word + value : undefined,
  );
  return shown.every((it) => it !== undefined) ? shown.sort() : undefined;
}

/** The names of all parameters that are set, with the value of each switch. */
function parametersOf(params: Record<string, unknown>): string[] | undefined {
  const found = new Set<string>();
  const walk = (value: unknown, path: string, depth: number): boolean => {
    if (value === undefined || value === null || value === "") return true;
    if (depth > MAX_DEPTH || found.size > MAX_PARAMETERS) return false;
    if (Array.isArray(value))
      return value.every((it) => walk(it, `${path}[]`, depth + 1));
    if (typeof value === "object")
      return Object.entries(value).every(
        ([name, it]) =>
          PARAMETER.test(name) &&
          walk(it, path ? `${path}.${name}` : name, depth + 1),
      );
    found.add(typeof value === "boolean" ? `${path}: ${String(value)}` : path);
    return true;
  };
  return walk(params, "", 0) && found.size <= MAX_PARAMETERS
    ? [...found].sort()
    : undefined;
}

/** The kind of this call, or undefined if it always asks. */
export function trustSubject(call: {
  agent: string;
  server: string;
  tool: string;
  tool_hash?: string | null | undefined;
  params: Record<string, unknown>;
}): TrustSubject | undefined {
  const { agent, server, tool, tool_hash = null, params } = call;
  // Also to people that the call does not name.
  if (openTargets(server, tool, params)) return undefined;
  if (![agent, server, tool].every((it) => NAME.test(it))) return undefined;
  const targets = targetsOf(params);
  const parameters = targets && parametersOf(params);
  return parameters && { agent, server, tool, tool_hash, targets, parameters };
}

/**
 * Everybody can get an address here, so "anybody at" one of these is no kind of call, also if it is
 * in `my_domains`. ponytail: the best known ones; a real list if somebody needs it.
 */
const PUBLIC_MAIL =
  /^((google|g|rediff|fast|proton|hot|t-online|zoho|tuta)?mail\.[a-z.]+|(outlook|live|msn|yahoo|ymail|icloud|me|mac|aol|gmx|web|yandex|qq|163|126|proton|pm|hey|tutanota|zoho|t-online)\.[a-z.]{2,6})$/;

/**
 * The same call to anybody in the same domains: undefined if somebody has no address, or is not in
 * one of `my_domains` (not checked if you leave it out).
 */
export function anybodySubject(
  subject: TrustSubject,
  my_domains?: readonly string[],
): TrustSubject | undefined {
  const domains = subject.targets.map((target) => {
    // "channel x@y" and the like have a space: a plain target never has one.
    const domain = /^[^ @]+@([^ @]+)$/.exec(target)?.[1];
    return domain &&
      !PUBLIC_MAIL.test(domain) &&
      (!my_domains || isMine(target, my_domains))
      ? ANYBODY + domain
      : undefined;
  });
  return domains.every((it) => it !== undefined)
    ? { ...subject, targets: [...new Set(domains)].sort() }
    : undefined;
}

/** Whether the redacted preview shows every target, so that you see who gets it. */
export const showsTargets = (
  subject: TrustSubject,
  preview: Record<string, unknown>,
): boolean =>
  JSON.stringify(targetsOf(preview)) === JSON.stringify(subject.targets);

/** Names a kind for the API and the gateway. It has a key: an address in it could be guessed. */
export const trustKey = (secret: Buffer, subject: TrustSubject): string =>
  createHmac("sha256", derivedKey(secret, "trust/v1"))
    .update(trustMessage(subject))
    .digest("base64url");

/** The keys that can let this call wait and not ask: its own kind, and anybody in your domains. */
export function trustKeys(
  secret: Buffer,
  call: Parameters<typeof trustSubject>[0],
  my_domains: readonly string[] = [],
): string[] {
  const subject = trustSubject(call);
  const anybody = subject && anybodySubject(subject, my_domains);
  return [subject, anybody].flatMap((it) => (it ? [trustKey(secret, it)] : []));
}

/** For the check of a gateway or the hook, before a call runs that the API let wait. */
export const CONFIRMED_TRUST = {
  rule: "trust",
  reason: "you confirmed that such calls need no question",
} as const;

/** What `consent:trust <id> confirm` and the phone confirm. */
export const trustHash = (subject: TrustSubject): string =>
  createHash("sha256").update(trustMessage(subject)).digest("hex");
