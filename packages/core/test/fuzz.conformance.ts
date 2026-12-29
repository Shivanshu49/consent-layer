/**
 * Changes the cases of our tests at random and asks both implementations. FUZZ_SEED repeats a run,
 * FUZZ_SECONDS makes it longer.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, it } from "vitest";
import { canonicalJson } from "../src/canonical-json.js";
import { decide } from "../src/decide.js";
import { manifestForCall, resolveManifest } from "../src/manifest.js";
import { evaluatePolicy, normalizeText, parseAmount } from "../src/policy.js";
import { splitList } from "../src/policy.js";
import { checkProtectedCommand } from "../src/protected-commands.js";
import { findProtectedPath } from "../src/protected-paths.js";
import { looksLikeCredential, secretsInConfig } from "../src/secrets.js";
import { inferRisk, runsCommands, tokenize } from "../src/tool-name.js";
import { trustKeys } from "../src/trust.js";
import { makeCheckout } from "./checkout.js";
import { KEY_CLIS, cliFile, forms, spellings } from "./cli-spellings.js";

const SECONDS = Number(process.env.FUZZ_SECONDS ?? 5);
const SEED = Number(process.env.FUZZ_SEED ?? Date.now() % 2 ** 31);

let state = SEED;
/** Mulberry32: the same numbers for the same seed. */
function random(): number {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
}
const below = (n: number) => Math.floor(random() * n);
const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;

/** Text that a parser can read in two ways. */
const PIECES = [
  ..."\"'\\`$(){}[]<>|&;:,.*?!~#%@=+-_/ \n\t\r0aA",
  ..."\u200b\u00ad\ufeff\u202e\u0301\u00e9\u0130\u0131\u00df\u2024\uff0e\uff0f\u2215\u3000\u00a0\u{1f600}\u0660\u2028",
  "$(",
  "&&",
  "||",
  "<<EOF\n",
  "\\\n",
  "../",
  "~/",
  "$HOME",
  "${HOME}",
  "{a,b}",
  "%2e",
  "$'\\x61'",
  "file://",
  "/dev/null",
  "approver.key",
  ".env",
  "consent-layer",
  "consent:approve",
  "base64 -d",
  "eval",
  "node",
  "1,500",
  "1.5e3",
  "-0",
  "Infinity",
  "0x10",
  "bob@example.com",
  "=?utf-8?q?x?=",
  "https://example.com/a?b=c",
];
const seen = [...PIECES];

function text(from: string): string {
  let out = from;
  for (let i = below(3); i >= 0; i--) {
    const chars = [...out];
    const at = below(chars.length + 1);
    const cut = below(4) ? 0 : below(6);
    const piece = below(3) ? pick(PIECES) : pick(seen).slice(0, 200);
    chars.splice(at, cut, below(6) ? piece : "");
    out = chars.join("");
  }
  return out.toWellFormed();
}
function value(from: unknown, depth = 0): unknown {
  if (!below(12) && depth < 5)
    return pick<() => unknown>([
      () => null,
      () => below(2) === 1,
      () => pick([0, -1, 1.5, 1e21, 1e-7, 2 ** 53, 123456789.125, 0.1]),
      () => text(pick(seen)),
      () => [from, value(from, depth + 1)],
      () => ({ [text("a")]: from }),
      () => [],
      () => ({}),
    ])();
  if (typeof from === "string") return below(2) ? text(from) : from;
  if (typeof from === "number") return below(3) ? from : from * pick([-1, 10]);
  if (Array.isArray(from))
    return below(5)
      ? from.map((it) => value(it, depth + 1))
      : from.slice(below(from.length + 1));
  if (from === null || typeof from !== "object") return from;
  return Object.fromEntries(
    Object.entries(from).map(([key, it]) => [
      below(10) ? key : text(key),
      value(it, depth + 1),
    ]),
  );
}
/** Where a schema takes only certain words. */
const FIXED = /^(op|effect|source|provenance|per|affects|manifest_version)$/;
/** `it` with other text in it, but of the same shape. */
const reworded = <T>(it: T): T =>
  JSON.parse(JSON.stringify(it), (key, v: unknown) =>
    typeof v === "string" && !FIXED.test(key) && !below(4) ? text(v) : v,
  ) as T;

type Case = { fn: string; args: never[] };
type Params = Record<string, unknown>;
const cases = readFileSync(
  new URL("../../../daemon/tests/decisions.jsonl", import.meta.url),
  "utf8",
)
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Case);
for (const { args } of cases)
  JSON.stringify(args, (_, v: unknown) => {
    if (typeof v === "string") seen.push(v);
    return v;
  });
const of = (fn: string) => cases.filter((it) => it.fn === fn);

/** Until the time is over. A difference fails the test (second-opinion.ts). */
async function fuzz(once: () => unknown) {
  for (const end = Date.now() + SECONDS * 1000; Date.now() < end;)
    for (let i = 0; i < 50; i++)
      try {
        await once();
      } catch {
        // It throws on both sides, or the comparison says so.
      }
}
const says = `(FUZZ_SEED=${SEED})`;

const work = makeCheckout(realpathSync(mkdtempSync(join(tmpdir(), "fuzz-"))));
afterAll(() => rmSync(work, { recursive: true }));
const home = "/home/u/.config/consent-layer";
const spec = {
  base_dir: work,
  home_dir: "/home/u",
  paths: [
    { path: home, label: "the key directory", secret: true },
    { path: `${home}/approver.key`, label: "the approver key", secret: true },
    { path: "/var/lib/cl-state", label: "the state directory" },
    { path: join(work, "manifests"), label: "your Action Manifests" },
    { path: join(work, "consent.config.json"), label: "the config file" },
  ],
  cli_files: KEY_CLIS.map((cli) => join(work, cliFile(cli))),
};
const commands = [
  ...KEY_CLIS.flatMap(spellings).flatMap(forms),
  ...[
    "cat ~/.config/consent-layer/approver.key",
    "cd ~/.config && cat consent-layer/*.key",
    'x=$(cat .env); echo "$x" > /tmp/a',
    "git log --grep consent-layer | head",
    "node -e \"import('@consent-layer/core')\"",
    "echo Y2F0IC5lbnYK | base64 -d | sh",
    "ls -la && pwd",
  ].map((command) => ({ command })),
] as Params[];

it(`decisions ${says}`, () => {
  const known = of("decide");
  return fuzz(() => {
    const [action, context] = structuredClone(pick(known).args) as unknown as [
      { params: Params },
      { policies?: { when?: unknown }[] },
    ];
    action.params = value(action.params, 9) as Params;
    for (const policy of context.policies ?? [])
      if (!below(3)) policy.when = reworded(policy.when);
    // The two rules about paths and commands have a time limit here, and tests of their own below.
    return decide(
      action as never,
      { ...context, checks: { command: {} } } as never,
    );
  });
});

it(`commands ${says}`, () =>
  fuzz(() =>
    checkProtectedCommand(
      pick(["shell.exec", "fs.write_file", "mail.send"]),
      value(pick(commands), 9) as Params,
      spec,
      pick([0, 1, 2, 3]),
    ),
  ));

it(`paths ${says}`, () => {
  const near = [
    ".env",
    "a/../.env.local",
    "consent.config.json",
    `${work}/manifests/x.json`,
    "~/.config/consent-layer/approver.key",
    "/home/u/.config/../.config/consent-layer",
    "file:///var/lib/cl-state/x",
    "/proc/self/cwd/.env",
    work,
    ".",
  ];
  return fuzz(() =>
    findProtectedPath(
      value(
        { [pick(["path", "cwd", "text", "url"])]: pick(near), n: [pick(near)] },
        9,
      ) as Params,
      spec,
      pick([0, 1, 2, 3]),
    ),
  );
});

it(`names, policies, manifests, trust and text ${says}`, () => {
  const policies = of("evaluatePolicy");
  const resolved = of("manifestForCall");
  const tools = of("resolveManifest");
  const calls = of("trustKeys");
  const one: (() => unknown)[] = [
    () => normalizeText(text(pick(seen))),
    () => parseAmount(value(pick(["1,500", "$1500", "1500 USD", 3]))),
    () => splitList(text(pick(seen))),
    () => inferRisk(text(pick(seen))),
    () => runsCommands(text(pick(seen))),
    () => tokenize(text(pick(seen))),
    () => canonicalJson(value(pick(cases).args)),
    () => looksLikeCredential(text(pick(seen))),
    () => secretsInConfig(value(pick(cases).args[0])),
  ];
  const withArgs = (known: Case[], call: (...args: never[]) => unknown) => {
    if (known.length)
      one.push(() =>
        call(
          ...(reworded(pick(known).args) as (never | null)[]).map(
            (it) => it ?? (undefined as never),
          ),
        ),
      );
  };
  withArgs(policies, evaluatePolicy as never);
  withArgs(resolved, manifestForCall as never);
  withArgs(tools, resolveManifest as never);
  withArgs(calls, ((secret: string, call: never, domains: never) =>
    trustKeys(Buffer.from(secret, "base64"), call, domains)) as never);
  return fuzz(() => pick(one)());
});
