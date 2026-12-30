import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COMPLIANCE } from "../../../apps/api/src/compliance.js";
import { COMMANDS } from "./commands.js";

/** The docs name links, scripts, variables and routes: every one must be in the code, and back. */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const files = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
  .split("\n")
  .filter((file) => file && existsSync(join(ROOT, file)));
// Plans and the changelog say what was true on their day.
const docs = files.filter(
  (f) =>
    f.endsWith(".md") && !f.startsWith("docs/design/") && f !== "CHANGELOG.md",
);
const code = files.filter(
  (f) =>
    /\.(ts|tsx|mjs|json|ya?ml|sh|py|rs|example)$|Dockerfile$/.test(f) &&
    !f.endsWith("pnpm-lock.yaml") &&
    f !== "packages/cli/src/docs.test.ts",
);
const names = (text: string) =>
  new Set(text.match(/\bCONSENT_[A-Z0-9_]*[A-Z0-9]\b/g) ?? []);
const scripts = ["package.json", "apps/mobile/package.json"].flatMap((file) =>
  Object.keys(
    (JSON.parse(read(file)) as { scripts: Record<string, string> }).scripts,
  ),
);

/** GitHub's id for a heading, near enough for ours. */
const slug = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
const anchors = (file: string) => {
  const text = read(file);
  return new Set([
    ...[...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1] ?? "")),
    ...[...text.matchAll(/<a id="([^"]+)"/g)].map((m) => m[1]),
  ]);
};

describe("the docs match the code", () => {
  it("the compliance page has the table of the report", () => {
    const text = read("docs/compliance.md").replace(/ +/g, " ");
    for (const { rule, shows, events, not } of COMPLIANCE)
      expect(text).toContain(`| ${rule} | ${shows} | \`${events}\` | ${not} |`);
  });

  it("every relative link leads to a file and a heading that exist", () => {
    const broken: string[] = [];
    for (const file of files.filter((f) => f.endsWith(".md")))
      for (const [, link = ""] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^[a-z]+:|^[^\w.#/]/.test(link)) continue;
        const [path, anchor] = link.split("#");
        const target = path ? normalize(join(dirname(file), path)) : file;
        if (!existsSync(join(ROOT, target))) broken.push(`${file}: ${link}`);
        else if (anchor && target.endsWith(".md"))
          if (!anchors(target).has(anchor)) broken.push(`${file}: ${link}`);
      }
    expect(broken).toEqual([]);
  });

  it("every pnpm script in the docs exists, and every consent: script is in the docs", () => {
    const text = docs.map(read).join("\n");
    const named = [...text.matchAll(/pnpm ([a-z][a-z0-9-]*:[a-z0-9:-]+)/g)].map(
      (m) => m[1] ?? "",
    );
    expect(named.filter((name) => !scripts.includes(name))).toEqual([]);
    const missing = scripts.filter(
      (name) => name.startsWith("consent:") && !text.includes(name),
    );
    expect(missing).toEqual([]);
  });

  it("every command of the npm package in the docs and the live guide exists", () => {
    const named = [...docs, "docs/site/index.html"].flatMap((file) =>
      [
        ...read(file).matchAll(
          /(?:npx consent-layer(?:@latest)?|bin\/consent-layer) ([a-z][a-z-]*)/g,
        ),
      ].map((m) => m[1] ?? ""),
    );
    expect(named.length).toBeGreaterThan(20);
    expect([...new Set(named)].filter((n) => !COMMANDS.includes(n))).toEqual(
      [],
    );
  });

  it("the live guide starts with the one command, and its links to the docs work", () => {
    const guide = read("docs/site/index.html");
    const quickstart = guide.slice(
      guide.indexOf('<section id="quickstart">'),
      guide.indexOf("</section>"),
    );
    for (const command of ["enroll", "init", "hook install", "gateways"])
      expect(quickstart).toContain(`bin/consent-layer ${command}</code>`);
    expect(quickstart).toContain("npx consent-layer up</code>");
    expect(quickstart).not.toContain("pnpm");
    const links = [
      ...guide.matchAll(/consent-layer\/blob\/main\/([^"#]+)(?:#([^"]+))?"/g),
    ];
    expect(links.length).toBeGreaterThan(5);
    const broken = links.filter(
      ([, path = "", anchor]) =>
        !existsSync(join(ROOT, path)) || (anchor && !anchors(path).has(anchor)),
    );
    expect(broken.map((m) => m[0])).toEqual([]);
    const own = [...guide.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
    expect(own.filter((id) => !guide.includes(`id="${id}"`))).toEqual([]);
  });

  it("every CONSENT_ variable in the docs is in the code, and every one we read is in the docs", () => {
    const inCode = names(code.map(read).join("\n"));
    expect(
      [...names(docs.map(read).join("\n"))].filter((n) => !inCode.has(n)),
    ).toEqual([]);
    // The agents' and the planning files are not where a user looks.
    const guides = names(
      docs
        .filter((f) => !/^(AGENTS|CLAUDE|PLAN|PROMPTS)\.md$/.test(f))
        .map(read)
        .join("\n"),
    );
    // Set by our own builds, never by a user.
    const ours = ["CONSENT_LAYER_PACKAGE", "CONSENT_LAYER_STACK"];
    const used = names(
      code
        .filter((f) => !/\.test\.tsx?$|\/test\/|\/e2e\//.test(f))
        .map(read)
        .join("\n"),
    );
    expect(
      [...used].filter((n) => !guides.has(n) && !ours.includes(n)),
    ).toEqual([]);
    // The API's own settings have no prefix.
    const env = [
      ...read("apps/api/src/env.ts").matchAll(/^ {2}([A-Z][A-Z_]+): /gm),
    ].map((m) => m[1] ?? "");
    expect(env.length).toBeGreaterThan(3);
    const api = read("docs/api.md");
    expect(env.filter((name) => !api.includes(`\`${name}\``))).toEqual([]);
  });

  it("docs/api.md has every route of the API, and no other", () => {
    const routes = files
      .filter((f) => /^apps\/api\/src\/.*controller\.ts$/.test(f))
      .flatMap((f) => {
        const text = read(f);
        const base = /@Controller\("([^"]*)"\)/.exec(text)?.[1] ?? "";
        return [
          ...text.matchAll(
            /^ {2}@(Get|Post|Put|Patch|Delete)\((?:"(.*)")?\)/gm,
          ),
        ].map(
          ([, method = "", path]) =>
            `${method.toUpperCase()} /${[base, path].filter(Boolean).join("/")}`,
        );
      });
    const text = read("docs/api.md");
    const known = new Set(routes);
    const named = [
      ...text.matchAll(/`(GET|POST|PUT|PATCH|DELETE) (\/[a-z][\w/:-]*)[?`{ ]/g),
    ].map(([, method, path]) => `${method} ${path}`);
    // Whole names: "POST /actions" is also the start of another one.
    expect(routes.filter((route) => !named.includes(route))).toEqual([]);
    expect(
      named.filter((r) => !known.has(r) && !/ \/(auth|api)\//.test(r)),
    ).toEqual([]);
  });
});
