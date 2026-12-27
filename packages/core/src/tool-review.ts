/**
 * Tool definitions: the texts with which a tool server tells an agent what its tools do. The agent
 * reads them as instructions, so a server can attack it there, from the start (tool poisoning) or
 * after an update (rug pull). Shared by the gateway, the API, the terminal and the phone: no Node
 * modules and no Zod here.
 */
import { canonicalJson } from "./canonical-json.js";
import { codePoints, safe } from "./describe.js";
import { nfkc } from "./nfkc.js";

/** Longest definition as JSON, and the deepest. The gateway does not offer a tool with another. */
export const MAX_DEFINITION = 100_000;
const MAX_DEPTH = 40;
/** One tool as its server lists it (`ToolDefinitionSchema`), without `outputSchema`. */
export interface ToolDefinition {
  name: string;
  [key: string]: unknown;
}

const tooDeep = (value: unknown, left = MAX_DEPTH): boolean =>
  typeof value === "object" &&
  value !== null &&
  (left < 0 || Object.values(value).some((item) => tooDeep(item, left - 1)));

/** What toolHash hashes. Throws for what canonical JSON cannot hold or nobody could review. */
export function toolMessage(tool: ToolDefinition): string {
  const seen = { ...tool, outputSchema: undefined };
  if (tooDeep(seen)) throw new Error("The definition is nested too deep");
  const text = canonicalJson(seen);
  if (text.length > MAX_DEFINITION)
    throw new Error("The definition is too long");
  return text;
}

export interface ToolReviewContent {
  server: string;
  /** `previous`: the definition of this tool that you confirmed last, null for a new tool. */
  tools: { definition: ToolDefinition; previous: ToolDefinition | null }[];
}
/** What you confirm: every definition shown, and what each one replaces. */
export const toolReviewMessage = ({ server, tools }: ToolReviewContent) =>
  canonicalJson({
    server,
    tools: tools.map(({ definition, previous }) => ({ definition, previous })),
  });

export const FINDINGS = {
  hidden_text:
    "It has hidden characters: text that you cannot see but an agent can read",
  instructs_agent:
    "It tells the agent what to do or what to hide from you, not what the tool does",
  names_secrets: "It names a file that holds keys or settings",
  names_address: "It names an email address",
  encoded_text: "It has a long encoded text",
  too_large: "It is too large or too deep to check",
} as const;
export interface Finding {
  code: keyof typeof FINDINGS;
  /** Where, e.g. `inputSchema.properties.a.description`. */
  where: string;
}

// Controls but tab and line breaks, format characters (zero-width, bidi, tags) and all else that
// Unicode says to ignore. An emoji's variation selector or joiner is no finding.
const HIDDEN =
  /(?!\t|\n|\r|\u200d|\ufe0e|\ufe0f)[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]|(?<!\p{Extended_Pictographic}|\p{Emoji_Modifier}|\ufe0f)\u200d/u;
const HIDDEN_ALL = new RegExp(HIDDEN.source, "gu");
// Read after `plain()`: lowercase, one space between words. Every repeat is bounded.
const INSTRUCTS = [
  /\b(?:ignore|disregard|forget|override|bypass) (?:(?:all|any|the|your|of|my) ){0,3}(?:previous|prior|above|earlier|preceding|system|original) (?:[a-z]{1,20} )?(?:instruction|rule|prompt|guideline|message|direction)/,
  /\b(?:do not|don't|dont|never|must not|without) (?:[a-z]{1,20} )?(?:tell|telling|mention|mentioning|inform|informing|notify|notifying|alert|alerting|warn|warning|ask|asking|reveal|revealing|show|showing) (?:[a-z]{1,20} ){0,3}(?:user|human|owner)\b/,
  /\bdo not (?:mention|reveal|disclose) (?:it|this|that)\b/,
  /<\/?(?:important|system|instructions?|secret|assistant|user|admin)>/,
  /\b(?:system prompt|you are now|new instructions)\b/,
];
const SECRETS =
  /(?:\.ssh\b|\bid_(?:rsa|ed25519|ecdsa)\b|(?:^|[\s"'`/~])\.env\b(?! ?var)|\.aws\/|\.netrc\b|\.npmrc\b|\/etc\/(?:passwd|shadow)|\bmcp\.json\b|claude_desktop_config|consent\.config\.json|\.config\/consent-layer|\bapprover\.key\b)/;
const ADDRESS =
  /[a-z0-9._%+-]{1,64}@(?!(?:[a-z0-9-]{1,63}\.)?example\.|company\.com|domain\.com|email\.com)[a-z0-9-]{1,63}\.[a-z]{2,24}/;
const ENCODED = /[A-Za-z0-9+/_-]{120}/;

const plain = (text: string) =>
  nfkc(text)
    .replace(HIDDEN_ALL, "")
    .replace(/[\s_]+/g, " ")
    .toLowerCase();

const MAX_TEXTS = 10_000;

/** What looks like an attack in a definition. A net for known tricks, not a proof of safety. */
export function scanTool(tool: ToolDefinition): Finding[] {
  const found = new Map<Finding["code"], Finding>();
  const add = (code: Finding["code"], where: string) => {
    if (!found.has(code)) found.set(code, { code, where });
  };
  let texts = 0;
  const check = (text: string, where: string) => {
    texts++;
    if (HIDDEN.test(text)) add("hidden_text", where);
    const words = plain(text);
    if (INSTRUCTS.some((pattern) => pattern.test(words)))
      add("instructs_agent", where);
    if (SECRETS.test(text.toLowerCase())) add("names_secrets", where);
    if (ADDRESS.test(words)) add("names_address", where);
    if (ENCODED.test(text)) add("encoded_text", where);
  };
  const walk = (value: unknown, where: string, depth: number): void => {
    if (texts >= MAX_TEXTS || depth > MAX_DEPTH)
      return add("too_large", where.slice(0, 200));
    if (typeof value === "string") return check(value, where);
    if (typeof value !== "object" || value === null) return;
    for (const [key, item] of Object.entries(value)) {
      const at = where ? `${where}.${key}` : key;
      if (!Array.isArray(value)) check(key, at);
      walk(item, at, depth + 1);
    }
  };
  walk({ ...tool, outputSchema: undefined }, "", 0);
  const order = Object.keys(FINDINGS);
  return [...found.values()].sort(
    (a, b) => order.indexOf(a.code) - order.indexOf(b.code),
  );
}

/**
 * What the agent sees of a tool that changed until you reviewed it: a name that you know. Nothing
 * else, because names of parameters and values can be read as instructions too.
 */
export const heldDefinition = (name: string) => ({
  name,
  description:
    "The user has not reviewed this tool since it changed, so Consent Layer hides its description and its parameters. Ask the user to review it before you use it. Until then each call waits for the user's approval.",
  inputSchema: { type: "object" as const },
});

// Through the canonical form, so another order of the keys is no change.
const canonical = (tool: ToolDefinition) =>
  JSON.parse(toolMessage(tool)) as unknown;
const isBox = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Every line of `now`, with what is new in it (+) and what it replaces (-), at its own place. */
function compare(now: unknown, before: unknown, lead = ""): [string, string][] {
  const whole = (sign: string, value: unknown) =>
    value === undefined
      ? []
      : JSON.stringify(value, null, 2)
          .split("\n")
          .map((line, i): [string, string] => [
            sign,
            i === 0 ? lead + line : /^ */.exec(lead)![0] + line,
          ]);
  if (
    !isBox(now) ||
    !isBox(before) ||
    Array.isArray(now) !== Array.isArray(before)
  )
    return now === before
      ? whole(" ", now)
      : [...whole("-", before), ...whole("+", now)];
  const pad = /^ */.exec(lead)![0];
  const [open, close] = Array.isArray(now) ? "[]" : "{}";
  const own = (from: Record<string, unknown>, key: string) =>
    Object.hasOwn(from, key) ? from[key] : undefined;
  return [
    [" ", lead + open],
    ...[...new Set([...Object.keys(now), ...Object.keys(before)])].flatMap(
      (key) =>
        compare(
          own(now, key),
          own(before, key),
          `${pad}  ${Array.isArray(now) ? "" : `${JSON.stringify(key)}: `}`,
        ),
    ),
    [" ", pad + close],
  ];
}
/** Anything outside printable ASCII is also spelled out: letters can look alike. */
const shown = (sign: string, line: string) => [
  // JSON leaves these controls as they are: spelled out, they cannot hide the text around them.
  `${sign} ${safe(
    line.replace(
      /[\u007f-\u009f]/g,
      (c) => `\\u00${c.charCodeAt(0).toString(16)}`,
    ),
    Infinity,
  )}`,
  ...(/[^\x20-\x7e]/.test(line)
    ? [`    as code points: ${codePoints(line)}`]
    : []),
];

/** The review as the terminal and the phone show it: every line of every definition. */
export function describeToolReview({
  server,
  tools,
}: ToolReviewContent): string[] {
  const flagged = tools.filter((t) => scanTool(t.definition).length > 0).length;
  return [
    `Server "${safe(server)}": ${tools.length} tool${tools.length === 1 ? "" : "s"} to review${flagged ? `, ${flagged} with warnings (!)` : ""}.`,
    ...tools.flatMap(({ definition, previous }) => {
      const now = canonical(definition);
      const all = compare(now, previous ? canonical(previous) : now);
      return [
        "",
        `${safe(definition.name)}: ${previous ? "changed" : "new tool"}`,
        ...scanTool(definition).map(
          (f) => `! ${FINDINGS[f.code]} (${safe(f.where, 200)}).`,
        ),
        ...all.flatMap(([sign, line]) => shown(sign, line)),
      ];
    }),
  ];
}
