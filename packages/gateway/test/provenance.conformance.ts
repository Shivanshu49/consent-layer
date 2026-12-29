import { expect, it } from "vitest";
import { createProvenanceTracker } from "../src/provenance.js";

/** Texts of random pieces that matter to the tracker, read and then used, in random spellings. */
const PIECES = [
  ..."@@@@....--__::://\\\\??##\"'<>()[]%&;, \n\t",
  ..."aZ09éß。İσς٣\u0301\u200b\u00ad\ufeff😀",
  ...["https://", "//", "http:/", "ssh://", "xn--", "example", "evil", "com"],
  ...["co", "md", "sh", "10.0.0.7", "[::1]", ":443/", "\\u0040", "&#64;"],
  ...["%40", "&commat;", "\\n", "%C3%A9", "eve@ev.il", "www.ev.il/x", "ｅ"],
  ...["a-long-word-that-is-longer-than-the-window", "user:pw@", "mailto:"],
];
const NAMES = ["to", "url", "body", "server", "name", "webhook"];

it("both read a random text in the same way", () => {
  const seed = Number(process.env.FUZZ_SEED ?? Date.now() % 1e9);
  const until = Date.now() + Number(process.env.FUZZ_SECONDS ?? 5) * 1000;
  let state = seed;
  const random = (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x7fffffff) * n) % n;
  };
  const text = (max: number) =>
    Array.from({ length: 1 + random(max) }, () => PIECES[random(PIECES.length)])
      .join("")
      .toWellFormed();
  let copies = 0;
  let asked = 0;
  while (Date.now() < until || asked < 100) {
    const tracker = createProvenanceTracker({ taint_calls: 0 });
    const read = [text(30), text(30)];
    for (const it of read)
      tracker.record("s", "web.fetch", {
        content: [{ type: "text", text: it }],
      });
    for (let i = 0; i < 6; i++) {
      const from = read[random(2)]!;
      const start = random(from.length);
      const part = from.slice(start, start + random(40)).toWellFormed();
      const value = random(3) ? part : text(4) + part + text(4);
      const name = NAMES[random(NAMES.length)]!;
      const { provenance } = tracker.check("s", {
        [name]: random(4) ? value : [{ x: value }],
      });
      asked++;
      if (provenance === "untrusted_content") copies++;
    }
  }
  console.log(`seed ${seed}: ${asked} questions, ${copies} copies`);
  expect(copies).toBeGreaterThan(10);
  expect(copies).toBeLessThan(asked - 10);
});
