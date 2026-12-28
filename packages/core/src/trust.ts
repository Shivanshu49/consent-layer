/**
 * Learned trust: which calls are "the same kind" as one that you approved. A kind is narrow on
 * purpose. Everything that nobody can read, or that you would not see, has no kind: it always asks.
 */
import { createHash, createHmac } from "node:crypto";
import { derivedKey } from "./secrets.js";
import {
  RECIPIENTS,
  isMine,
  isRecord,
  openTargets,
  recipientsOf,
  valuesNamed,
} from "./summary.js";
import { ANYBODY, type TrustSubject, trustMessage } from "./trust-review.js";

const CHANNEL = /^(channel|conversation|chat)(id)?$/;
const REPOSITORY = /^repo(sitory)?(name)?$/;
const OWNER = /^(repo)?owner$/;
/** Other names for who or what gets it. We do not read them, so such a call always asks. */
const OTHER =
  /^(user|member|contact|person|people|customer|assignee|reviewer|phone|email|mail|address|destination|target|receiver|group|team|webhook|endpoint|host|domain|account|gist|project|board|workspace)(s|es|id|ids|name|names|number|numbers|address|addresses|url)?$/;
/** Text for people. It can say anything. The value of every other parameter is part of the kind. */
const TEXT =
  /^(subject|body|text|message|content|title|description|html|(html|text)body|body(html|text)|comment|notes?|caption|markdown)$/;
/** Text that a mail server can write into a header. After a line break there, a "Bcc:" can follow. */
const LINE = /^(subject|title|caption)$/;
const BREAK = /[\p{Cc}\p{Zl}\p{Zp}]/u;
/** One address. A name beside it, or anything that we would skip, gives the call no kind. */
const MAILBOX = /^[\w.!#$%&'*+/=?^`{|}~-]{1,64}@[a-z0-9.-]{1,253}$/i;
const MAX_TARGETS = 20;
const MAX_DEPTH = 8;
const MAX_PARAMETERS = 100;
/** What a display shows as it is. A name or a value that it cannot show gets no trust. */
const PLAIN = /^[\x21-\x7e]{1,200}$/;
/** The same for the agent, the server and the tool ("Claude Code" has a space), and for a value. */
const NAME = /^[\x20-\x7e]{1,200}$/;
const PARAMETER = /^[\w-]{1,64}$/;

/** Nobody, in a parameter for recipients. */
const isNobody = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

const isAddresses = (value: unknown): boolean =>
  (Array.isArray(value) ? value : [value]).every(
    (it) =>
      typeof it === "string" &&
      it.split(/[,;]/).every((one) => MAILBOX.test(one.trim())),
  );

/** Who or what gets it: undefined if there is nobody, or if we cannot tell who all are. */
function targetsOf(params: Record<string, unknown>): string[] | undefined {
  const named = (names: RegExp) =>
    valuesNamed(params, names).filter((value) => !isNobody(value));
  const recipients = named(RECIPIENTS);
  // Two such parameters could change their people: a hidden copy would be hidden no more.
  if (recipients.length > 1 || !recipients.every(isAddresses)) return undefined;
  if (named(OTHER).length > 0) return undefined;
  const { addresses, unread, more } = recipientsOf(params);
  if (unread > 0 || more) return undefined;
  const targets: [string, unknown][] = addresses.map((it) => ["", it]);
  for (const [word, names] of [
    ["channel ", CHANNEL],
    ["repository ", REPOSITORY],
    ["owner ", OWNER],
  ] as const) {
    const [value, ...more] = valuesNamed(params, names);
    // An empty one can mean all of them.
    if (value !== undefined) targets.push([word, more.length ? NaN : value]);
  }
  if (targets.length === 0 || targets.length > MAX_TARGETS) return undefined;
  const shown = targets.map(([word, value]) =>
    typeof value === "string" && PLAIN.test(value) ? word + value : undefined,
  );
  return shown.every((it) => it !== undefined) ? shown.sort() : undefined;
}

/**
 * Each parameter that is set, with its value. Without the value: a target, because targetsOf() has
 * it, and text for people.
 */
function parametersOf(params: Record<string, unknown>): string[] | undefined {
  const found: string[] = [];
  const add = (it: string) => found.push(it) <= MAX_PARAMETERS;
  /** `names`: each name on the way, without the places in a list. */
  const walk = (value: unknown, path: string, names: string[]): boolean => {
    if (value === undefined) return true;
    if (names.length > MAX_DEPTH) return false;
    if (Array.isArray(value) && value.length > 0)
      return (
        value.length <= MAX_PARAMETERS &&
        // A list counts as a name: valuesNamed() does not look into one.
        value.every((it, i) => walk(it, `${path}[${i}]`, [...names, ""]))
      );
    if (isRecord(value) && Object.keys(value).length > 0)
      return Object.entries(value).every(([name, it]) => {
        if (!PARAMETER.test(name)) return false;
        const plain = name.toLowerCase().replace(/[_-]/g, "");
        const at = path ? `${path}.${name}` : name;
        // Exactly where valuesNamed() reads one.
        const isAt = (...targets: RegExp[]) =>
          names.length < 2 && targets.some((it) => it.test(plain));
        if (isAt(RECIPIENTS) && isNobody(it)) return true;
        return isAt(RECIPIENTS, CHANNEL, REPOSITORY, OWNER)
          ? add(at)
          : walk(it, at, [...names, plain]);
      });
    if (typeof value !== "boolean" && names.every((it) => !it || TEXT.test(it)))
      return (
        !(
          typeof value === "string" &&
          names.some((it) => LINE.test(it)) &&
          BREAK.test(value)
        ) && add(path)
      );
    const shown = JSON.stringify(value);
    return NAME.test(shown) && add(`${path}: ${shown}`);
  };
  return walk(params, "", []) ? found.sort() : undefined;
}

/** The kind of this call, or undefined if it always asks. */
export function trustSubject(call: {
  agent: string;
  server: string;
  tool: string;
  tool_hash?: string | null | undefined;
  params: Record<string, unknown>;
}): TrustSubject | undefined {
  const { agent, server, tool, tool_hash, params } = call;
  // Only the gateway sees definitions. Without one, another server can have the same name.
  if (!tool_hash) return undefined;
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
const PUBLIC_MAIL = new RegExp(
  `^((google|g|rediff|fast|proton|hot|t-online|zoho|tuta|laposte|han|kpn|fox)?mail|${[
    "outlook|live|msn|yahoo|ymail|rocketmail|icloud|me|mac|aol|gmx|web|proton|pm|hey|duck|zoho",
    "yandex|ya|rambler|bk|inbox|list|qq|163|126|yeah|sina|sohu|naver|daum|nate|tutanota|tuta|posteo|mailbox",
    "comcast|verizon|att|sbcglobal|bellsouth|cox|charter|shaw|rogers|btinternet|sky|bigpond|optusnet",
    "orange|wanadoo|free|sfr|laposte|libero|virgilio|tiscali|alice|t-online|freenet|arcor|bluewin",
    "telenet|skynet|ziggo|xs4all|uol|bol|terra|seznam|wp|o2|interia|onet",
  ].join("|")})\\.[a-z.]{2,6}$`,
);

/**
 * The same call to anybody in the same domains: undefined if somebody has no address, or is not in
 * one of `my_domains` (not checked if you leave it out).
 */
export function anybodySubject(
  subject: TrustSubject,
  my_domains?: readonly string[],
): TrustSubject | undefined {
  const domains = subject.targets.map((target) => {
    // "channel x@y" and the like have a space: a plain target never has one. Old mail servers send
    // "a%b.example@example.com" on to b.example.
    const domain = /^[^ @%!]+@([^ @]+)$/.exec(target)?.[1];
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

/** Whether the redacted preview shows every target and every value, so that you see them all. */
export const isShown = (
  subject: TrustSubject,
  preview: Record<string, unknown>,
): boolean =>
  JSON.stringify([targetsOf(preview), parametersOf(preview)]) ===
  JSON.stringify([subject.targets, subject.parameters]);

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

/** For the check of a gateway, before a call runs that the API let wait. */
export const CONFIRMED_TRUST = {
  rule: "trust",
  reason: "you confirmed that such calls need no question",
} as const;

/** What `consent:trust <id> confirm` and the phone confirm. */
export const trustHash = (subject: TrustSubject): string =>
  createHash("sha256").update(trustMessage(subject)).digest("hex");
