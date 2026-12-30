import { nfkc } from "./nfkc.js";

/**
 * Finds the other computers that a text names. Every pattern takes linear time: an agent, a tool
 * server or an attacker writes these texts.
 */
const LABELS = String.raw`(?:[\p{L}\p{N}\p{M}_-]+\.)+`;
const TOP = String.raw`(?:xn--[a-z0-9-]+|\p{L}[\p{L}\p{M}]+)`;
/** `mail.example`, `203.0.113.9` */
export const HOST_NAME = String.raw`(?:${LABELS}${TOP}|\d{1,3}(?:\.\d{1,3}){3})`;

const STOP = String.raw`\s<>"'\x60()\[\]/\\?#@`;
/** What programs read as an address: `https:/x`, `https:\\x`, `ssh://x`, `//x` and `\\x` too. */
const WITH_SLASHES = new RegExp(
  String.raw`(?:(?<![\p{L}\p{N}])(?:(?:https?|wss?|ftp):[/\\]*|[a-z][a-z0-9+.-]{1,30}:\/\/)|(?<![:\p{L}\p{N}/\\])[/\\]{2})((?:[^${STOP}]*@)*(?:\[[0-9a-f:.]+\]|[^${STOP}]+))`,
  "giu",
);
/** Also with a user before it and a dot after it: `me@x.example./page`. */
const BARE = new RegExp(
  String.raw`^\s*([^${STOP}]*@)?(${HOST_NAME}|\[[0-9a-f:.]+\])\.?(?=\s*$|[/\\:?#])`,
  "iu",
);

// `notes.md` and `main.ts:42` look like hosts. The first list has no top-level domain in it.
const FILE_ENDS = new Set(
  "txt json jsonl yaml yml toml xml html htm css js mjs cjs ts mts cts tsx jsx csv tsv pdf doc docx xls xlsx ppt pptx odt png jpg jpeg gif svg webp wav log lock gz tar tgz xz java kt swift go rb php cpp hpp sql ipynb ini cfg conf env bak tmp db sqlite exe dll bat vue".split(
    " ",
  ),
);
const BOTH = new Set("md py sh rs pl cc zip mov so ps mk".split(" "));

/** Without the characters that nobody sees: a program that opens an address leaves them out. */
const plain = (text: string) =>
  nfkc(text)
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replaceAll("。", ".");

/** The host's name as a program connects to it, or undefined. `authority` can have a user and a port. */
export function hostOf(authority: string): string | undefined {
  try {
    return new URL(`http://${authority}`).hostname.replace(/\.$/, "");
  } catch {
    // A name that this library refuses, but perhaps not the program that opens it: as text.
    // eslint-disable-next-line no-control-regex
    if (/^[\x00-\x7f]*$/.test(authority)) return undefined;
    return plain(authority)
      .toLowerCase()
      .split(/[/\\?#]/, 1)[0]!
      .split("@")
      .at(-1)!
      .replace(/:\d*$/, "")
      .replace(/\.$/, "");
  }
}

/** The host of every address in a text that has a scheme or two slashes. */
export const hostsIn = (text: string): string[] =>
  Array.from(plain(text).matchAll(WITH_SLASHES), ([, it]) =>
    hostOf(it!),
  ).filter((host) => host !== undefined && host !== "") as string[];

/** The host if a value is one, or starts with one (`x.example/page`), and is not a file's name. */
export function bareHost(
  value: string,
): { host: string; rest: string; user: boolean } | undefined {
  const text = plain(value);
  const [all, user, name] = BARE.exec(text) ?? [];
  if (all === undefined || name === undefined) return undefined;
  const rest = text.slice(all.length).trim();
  const labels = name.toLowerCase().split(".");
  const end = labels.at(-1)!;
  if (
    FILE_ENDS.has(end) ||
    (BOTH.has(end) && labels.length === 2 && !/^(?::\d+)?[/\\?]/.test(rest))
  )
    return undefined;
  const host = hostOf(name);
  return host ? { host, rest, user: user !== undefined } : undefined;
}

// Markdown puts a backslash before any sign: `john\_doe`.
const ESCAPES =
  /\\(?:u([0-9a-f]{4})|([nrtbf])|([!-/:-@[-`{-~])|x([0-9a-f]{2}))|&#(?:x0*([0-9a-f]{1,6})|0*(\d{1,7}));?|&(commat|period|colon|sol|amp);|((?:%[0-9a-f]{2})+)/gi;
const ENTITIES: Record<string, string> = {
  commat: "@",
  period: ".",
  colon: ":",
  sol: "/",
  amp: "&",
};
const char = (code: number) =>
  code <= 0x10ffff ? String.fromCodePoint(code) : " ";

/**
 * A text, and what it says after one, two or three steps of decoding: JSON, HTML and `%40`. A
 * model reads all of them, and writes the plain address.
 */
export function decodings(text: string): string[] {
  const all = [text];
  for (let last = text; all.length < 4; all.push(last)) {
    const next = last.replace(
      ESCAPES,
      (
        it: string,
        u?: string,
        space?: string,
        same?: string,
        short?: string,
        hex?: string,
        dec?: string,
        entity?: string,
        percent?: string,
      ) => {
        if (space) return " ";
        if (same) return same;
        if (entity) return ENTITIES[entity.toLowerCase()]!;
        const code = u ?? short ?? hex;
        if (code) return char(parseInt(code, 16));
        if (dec) return char(Number(dec));
        try {
          return decodeURIComponent(percent!);
        } catch {
          return it.replace(/%([0-7][0-9a-f])/gi, (_, h: string) =>
            char(parseInt(h, 16)),
          );
        }
      },
    );
    if (next === last) break;
    last = next;
  }
  return all;
}

const ADDRESS_WORDS = new Set([
  "url", "urls", "uri", "uris", "href", "link", "links", "webhook", "endpoint", "domain", "domains",
  "host", "hostname", "site", "website",
]); // prettier-ignore
/** These often stand for something else (`address: "12 Main St"`): only a host's name counts. */
const HOST_WORDS = new Set([
  "server",
  "address",
  "target",
  "origin",
  "destination",
]);

const hasAddress = (text: string) =>
  /https?:/i.test(text) || hostsIn(text).length > 0;

/**
 * True if a value is, or can be, the address of another computer. `named`: what it stands under
 * says so. `page: "x.example"` with one dot and no page is not one: `john.smith` looks the same.
 */
export function namesAddress(
  value: unknown,
  words: (key: string) => string[],
  named?: "address" | "host",
): boolean {
  if (typeof value === "string") {
    if (value.trim() === "") return false;
    if (named === "address" && !/^\s*file:/i.test(value)) return true;
    // A program that reads an address leaves these out.
    const text = value.replace(/[\t\r\n]/g, "");
    if (hasAddress(text)) return true;
    const bare = bareHost(text);
    return (
      bare !== undefined &&
      (bare.rest !== "" ||
        // An email address reaches nobody in a read.
        (!bare.user &&
          (named === "host" ||
            (!/^[\d.]+$/.test(bare.host) && bare.host.split(".").length > 2))))
    );
  }
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value))
    return value.some((item) => namesAddress(item, words, named));
  return Object.entries(value).some(
    ([key, item]) =>
      hasAddress(key) ||
      namesAddress(
        item,
        words,
        words(key).some((word) => ADDRESS_WORDS.has(word))
          ? "address"
          : (named ??
              (words(key).some((word) => HOST_WORDS.has(word))
                ? "host"
                : undefined)),
      ),
  );
}
