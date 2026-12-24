import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { environment, fakeNpm } from "../test/fake-npm.js";
import { cleanEnv, exec } from "../test/pack.js";
import {
  checkEnvironments,
  checkFree,
  checkTag,
  distTag,
  NEEDS,
  target,
} from "../release.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "consent-release-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the npm tag", () => {
  it("is next for a pre-release and latest for a normal version", () => {
    expect(distTag("0.2.0-rc.1")).toBe("next");
    expect(distTag("1.10.0-rc.12")).toBe("next");
    expect(distTag("0.2.0")).toBe("latest");
  });
  it.each([
    "",
    "v0.2.0",
    "0.2",
    "0.2.0-",
    "0.2.0-beta.1",
    "0.2.0-rc",
    "0.2.0-rc.01",
    "0.2.0+rc.1",
    "00.2.0",
    "0.2.0 ",
    "0.2.0\n",
    "latest",
  ])("refuses the version %j", (version) => {
    expect(() => distTag(version)).toThrow(/is not a version like/);
  });
});

describe("the tag", () => {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
        },
      },
    ).trim();
  const commit = (message: string) => {
    git("commit", "--quiet", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  let old: string;
  let branch: string;
  let merge: string;
  beforeEach(() => {
    git("init", "--quiet", "--initial-branch=main");
    mkdirSync(join(dir, "packages", "cli"), { recursive: true });
    writeFileSync(
      join(dir, "packages", "cli", "package.json"),
      JSON.stringify({ name: "consent-layer", version: "0.2.0-rc.1" }),
    );
    git("add", ".");
    old = commit("first");
    git("switch", "--quiet", "-c", "feature");
    branch = commit("on a branch");
    git("switch", "--quiet", "main");
    git("merge", "--quiet", "--no-ff", "-m", "merge", "feature");
    merge = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", merge);
  });

  it("names the version, on a commit that main had", () => {
    expect(checkTag(dir, "refs/tags/v0.2.0-rc.1")).toEqual({
      version: "0.2.0-rc.1",
      commit: merge,
    });
    // Main can have moved on since.
    git("checkout", "--quiet", old);
    expect(checkTag(dir, "refs/tags/v0.2.0-rc.1").commit).toBe(old);
  });
  it.each([
    "refs/tags/v0.2.0",
    "refs/tags/v0.2.0-rc.2",
    "refs/tags/0.2.0-rc.1",
    "refs/tags/v0.2.0-rc.1x",
    "refs/heads/v0.2.0-rc.1",
    "refs/heads/main",
    "refs/pull/20/merge",
    "v0.2.0-rc.1",
    "",
  ])("refuses %j for the version 0.2.0-rc.1", (ref) => {
    expect(() => checkTag(dir, ref)).toThrow(/must be v0\.2\.0-rc\.1/);
  });
  it("refuses a commit that is not on main", () => {
    git("switch", "--quiet", "-c", "other");
    commit("never merged");
    expect(() => checkTag(dir, "refs/tags/v0.2.0-rc.1")).toThrow(/not on main/);
  });
  it("refuses a commit of a merged branch: main never was that commit", () => {
    git("checkout", "--quiet", branch);
    expect(() => checkTag(dir, "refs/tags/v0.2.0-rc.1")).toThrow(/not on main/);
  });
  it("refuses if it cannot see main", () => {
    git("update-ref", "-d", "refs/remotes/origin/main");
    expect(() => checkTag(dir, "refs/tags/v0.2.0-rc.1")).toThrow();
  });
});

describe("what a release asks npm and GitHub", () => {
  let npm: Awaited<ReturnType<typeof fakeNpm>>;
  beforeEach(async () => {
    npm = await fakeNpm();
  });
  afterEach(() => npm.close());

  it("goes on if npm does not know the package or the version", async () => {
    await checkFree(`${npm.url}/`, "0.2.0-rc.1");
    npm.versions = ["0.0.0-stage", "0.2.0-rc.1"];
    await checkFree(`${npm.url}/`, "0.2.0");
  });
  it("refuses a version that npm has, or had", async () => {
    npm.versions = ["0.0.0-stage", "0.2.0-rc.1"];
    const again = () => checkFree(`${npm.url}/`, "0.2.0-rc.1");
    await expect(again()).rejects.toThrow(/npm has 0\.2\.0-rc\.1 already/);
    npm.unpublished = ["0.2.0-rc.1"];
    await expect(again()).rejects.toThrow(/npm has 0\.2\.0-rc\.1 already/);
  });
  it("refuses a version older than the one that has its npm tag", async () => {
    npm.versions = ["0.9.0", "0.10.0", "0.11.0-rc.9"];
    npm.tags = { latest: "0.10.0", next: "0.11.0-rc.9" };
    for (const [old, message] of [
      ["0.9.1", /latest is 0\.10\.0/],
      ["0.2.0", /latest is 0\.10\.0/],
      ["0.10.0-rc.10", /next is 0\.11\.0-rc\.9/],
      ["0.11.0-rc.2", /next is 0\.11\.0-rc\.9/],
    ] as const)
      await expect(checkFree(`${npm.url}/`, old)).rejects.toThrow(message);
    for (const higher of ["0.10.1", "0.11.0", "1.0.0", "0.11.0-rc.10"])
      await checkFree(`${npm.url}/`, higher);
    // npm can give latest to a release candidate, for example after an unpublish.
    npm.tags = { latest: "0.11.0-rc.1" };
    await checkFree(`${npm.url}/`, "0.11.0");
  });
  it("refuses if npm does not answer clearly", async () => {
    const good = { versions: {}, time: {}, "dist-tags": {} };
    for (const [broken, message] of [
      [{ status: 500, body: good }, /npm answers 500/],
      [{ status: 403, body: good }, /npm answers 403/],
      [{ body: {} }, /has no versions/],
      [{ body: { versions: {} } }, /has no versions/],
      [{ body: { versions: {}, time: {} } }, /has no versions/],
      [{ body: Buffer.from("<html>") }, /JSON/],
    ] as const) {
      npm.broken = broken;
      await expect(checkFree(`${npm.url}/`, "0.2.0")).rejects.toThrow(message);
    }
    npm.close();
    await expect(checkFree(`${npm.url}/`, "0.2.0")).rejects.toThrow(/npm/);
  });

  it("accepts both environments as the docs set them up", async () => {
    await checkEnvironments(`${npm.url}/`, "token");
  });
  it.each<[string, (one: ReturnType<typeof environment>) => void, RegExp]>([
    [
      "no reviewer",
      (one) => one.protection_rules.shift(),
      /Required reviewers/,
    ],
    [
      "an empty list of reviewers",
      (one) => (one.protection_rules[0]!.reviewers = []),
      /Required reviewers/,
    ],
    [
      "a reviewer besides the owner",
      (one) =>
        one.protection_rules[0]!.reviewers!.push({
          type: "User",
          reviewer: { login: "somebody" },
        }),
      /Required reviewers/,
    ],
    [
      "administrators who can skip it",
      (one) => (one.can_admins_bypass = true),
      /administrators/,
    ],
    [
      "no rule for branches and tags",
      (one) => (one.deployment_branch_policy = null),
      /v\*/,
    ],
    [
      "any protected branch",
      (one) =>
        (one.deployment_branch_policy = { custom_branch_policies: false }),
      /v\*/,
    ],
    [
      "a branch besides the tags",
      (one) => one.policies.push({ name: "main", type: "branch" }),
      /v\*/,
    ],
    [
      "a branch named v*",
      (one) => (one.policies = [{ name: "v*", type: "branch" }]),
      /v\*/,
    ],
    [
      "every tag",
      (one) => (one.policies = [{ name: "*", type: "tag" }]),
      /v\*/,
    ],
  ])("refuses an environment with %s", async (_, change, message) => {
    for (const name of ["release-images", "release-npm"]) {
      const one = environment();
      change(one);
      npm.environments = {
        "release-images": environment(),
        "release-npm": environment(),
        [name]: one,
      };
      const checked = checkEnvironments(`${npm.url}/`, "token");
      await expect(checked).rejects.toThrow(message);
      await expect(checked).rejects.toThrow(name);
    }
  });
  it("refuses if an environment is missing: GitHub would make it without a rule", async () => {
    npm.environments["release-npm"] = undefined;
    await expect(checkEnvironments(`${npm.url}/`, "token")).rejects.toThrow(
      /release-npm does not exist/,
    );
  });
  it("says so if GitHub does not answer", async () => {
    npm.close();
    await expect(checkEnvironments(`${npm.url}/`, "token")).rejects.toThrow(
      /GitHub does not answer/,
    );
  });
});

describe("where it goes", () => {
  it("is GHCR and npm, and in a dry run only this machine", () => {
    expect(target({})).toEqual({
      images: "ghcr.io/shivanshu49/consent-layer-",
      npm: "https://registry.npmjs.org/",
      github: "https://api.github.com/",
      dry: false,
    });
    expect(target({ RELEASE_DRY_RUN: "5000:4873" })).toEqual({
      images: "localhost:5000/shivanshu49/consent-layer-",
      npm: "http://localhost:4873/",
      github: "http://localhost:4873/",
      dry: true,
    });
    for (const RELEASE_DRY_RUN of ["", "1", "evil.example:1", "5000:4873/x"])
      expect(() => target({ RELEASE_DRY_RUN })).toThrow(/RELEASE_DRY_RUN/);
  });
});

// The release runs on Linux only.
describe.skipIf(process.platform === "win32")("npm stage publish", () => {
  let npm: Awaited<ReturnType<typeof fakeNpm>>;
  let file: string;
  const hash = () =>
    createHash("sha256").update(readFileSync(file)).digest("hex");
  /** The file `npm pack` makes of a package with these fields. */
  const packed = (fields: object) => {
    const from = mkdtempSync(join(dir, "package-"));
    writeFileSync(
      join(from, "package.json"),
      JSON.stringify({
        name: "consent-layer",
        version: "0.2.0-rc.1",
        ...fields,
      }),
    );
    const run = spawnSync("npm", ["pack", "--json"], {
      cwd: from,
      encoding: "utf8",
      env: cleanEnv(dir),
    });
    expect(run.status, run.stderr).toBe(0);
    return join(
      from,
      readdirSync(from).find((it) => it.endsWith(".tgz"))!,
    );
  };
  /** `node release.ts stage <file>`, as release-npm runs it. */
  const stage = (env: NodeJS.ProcessEnv = {}, version = "0.2.0-rc.1") =>
    exec(
      process.execPath,
      [join(import.meta.dirname, "..", "release.ts"), "stage", file],
      {
        cwd: dir,
        env: {
          ...cleanEnv(dir),
          ...npm.github(),
          RELEASE_DRY_RUN: `1:${new URL(npm.url).port}`,
          GITHUB_REF: `refs/tags/v${version}`,
          SHA256: hash(),
          NODE_AUTH_TOKEN: "",
          ...env,
        },
      },
    );
  const uploads = () =>
    npm.calls.filter((call) => call.startsWith("POST /-/stage"));
  beforeEach(async () => {
    npm = await fakeNpm();
    file = packed({});
  });
  afterEach(() => npm.close());

  it("rc.1: stages the tested file for next with the token, and makes nothing public", async () => {
    npm.token = "npm_secret_of_rc1";
    // While npm runs, too: the settings that it gets are a file.
    let files = "not asked";
    npm.during = () =>
      (files = String(spawnSync("grep", ["-rlF", npm.token, dir]).stdout));
    const { code, stdout, stderr } = await stage({
      NODE_AUTH_TOKEN: npm.token,
      TMPDIR: dir,
    });
    expect(code, stdout + stderr).toBe(0);
    expect(files).toBe("");
    const [[id, staged]] = [...npm.staged] as [[string, object]];
    expect(staged).toEqual({
      version: "0.2.0-rc.1",
      tag: "next",
      sha256: hash(),
    });
    expect(npm.tags).toEqual({ latest: "0.0.0-stage" });
    expect(stdout).toContain(id);
    // What you compare on npmjs.com before you approve.
    const shasum = createHash("sha1").update(readFileSync(file)).digest("hex");
    expect(stdout).toContain(shasum);
    expect(stdout + stderr).not.toContain(npm.token);
    npm.approve(id);
    expect(npm.tags).toEqual({ latest: "0.0.0-stage", next: "0.2.0-rc.1" });
  });
  it("v0.2.0: needs no token once npm trusts the workflow, and goes to latest", async () => {
    npm.trusted = true;
    file = packed({ version: "0.2.0" });
    const { code, stdout, stderr } = await stage({}, "0.2.0");
    expect(code, stdout + stderr).toBe(0);
    expect([...npm.staged.values()]).toEqual([
      { version: "0.2.0", tag: "latest", sha256: hash() },
    ]);
  });
  it("without a token and without trust it says what to do", async () => {
    const { code, stdout, stderr } = await stage();
    expect(code).toBe(1);
    expect(stdout + stderr).toContain("docs/releasing.md");
    expect(stdout + stderr).toMatch(/Nothing is public/);
    expect(npm.staged.size).toBe(0);
  });
  it("refuses a file that is not the tested one", async () => {
    npm.token = "t";
    const { code, stderr } = await stage({
      NODE_AUTH_TOKEN: "t",
      SHA256: createHash("sha256").update("another").digest("hex"),
    });
    expect(code).toBe(1);
    expect(stderr).toMatch(/not the file that was tested/);
    for (const SHA256 of ["", undefined, "x"])
      expect((await stage({ NODE_AUTH_TOKEN: "t", SHA256 })).code).toBe(1);
    expect(uploads()).toEqual([]);
  });
  it("refuses a version that is public or waits already", async () => {
    npm.token = "t";
    expect((await stage({ NODE_AUTH_TOKEN: "t" })).code).toBe(0);
    const waits = await stage({ NODE_AUTH_TOKEN: "t" });
    expect(waits.code).toBe(1);
    expect(waits.stderr).toMatch(/already staged/);
    npm.approve([...npm.staged.keys()][0]!);
    const { length } = uploads();
    const there = await stage({ NODE_AUTH_TOKEN: "t" });
    expect(there.code).toBe(1);
    expect(there.stderr).toMatch(/npm has 0\.2\.0-rc\.1 already/);
    expect(uploads()).toHaveLength(length);
  });
  it.each<[string, object, string?]>([
    ["another version", { version: "0.2.0" }],
    ["another name", { name: "consent-layer-x" }],
    ["a tag of its own", { tag: "latest" }],
    ["a tag in publishConfig", { publishConfig: { tag: "latest" } }],
    [
      "a registry in publishConfig",
      { publishConfig: { registry: "http://localhost:1/" } },
    ],
    [
      "a version that is no release",
      { version: "0.2.0-beta.1" },
      "0.2.0-beta.1",
    ],
  ])("refuses a file with %s", async (_, fields, version) => {
    npm.token = "t";
    file = packed(fields);
    const { code, stderr } = await stage({ NODE_AUTH_TOKEN: "t" }, version);
    expect(code, stderr).toBe(1);
    expect(npm.calls.filter((call) => call.startsWith("POST"))).toEqual([]);
  });
  it("refuses to run from anything but the tag", async () => {
    npm.token = "t";
    for (const GITHUB_REF of [
      "refs/heads/main",
      "refs/pull/1/merge",
      "refs/tags/v0.2.0",
      undefined,
    ])
      expect((await stage({ NODE_AUTH_TOKEN: "t", GITHUB_REF })).code).toBe(1);
    expect(uploads()).toEqual([]);
  });
});

describe("the workflows", () => {
  const folder = join(import.meta.dirname, "../../../.github/workflows");
  const files = readdirSync(folder);
  // Git on Windows ends the lines with \r\n.
  const read = (file: string) =>
    readFileSync(join(folder, file), "utf8").replaceAll("\r\n", "\n");
  /** The text of each job, without comments. */
  const jobs = (file: string) => {
    const text = read(file).replace(/(^|\s)#.*$/gm, "$1");
    const [head, ...rest] = text.split(/^jobs:\n/m) as [string, string];
    const all = rest
      .join("")
      .split(/^ {2}(?=[\w-]+:\n)/m)
      .slice(1);
    return {
      head,
      jobs: Object.fromEntries(
        all.map((job) => [job.slice(0, job.indexOf(":")), job]),
      ),
    };
  };
  const { head, jobs: release } = jobs("release.yml");
  /** Which of all the jobs have this text in them. */
  const having = (text: RegExp) =>
    files.flatMap((file) => {
      const all = jobs(file);
      return [["", all.head] as const, ...Object.entries(all.jobs)]
        .filter(([, job]) => text.test(job))
        .map(([name]) => `${file} ${name}`.trim());
    });

  it("pin every action to a commit, with its version beside it", () => {
    for (const file of files)
      for (const [, what] of read(file).matchAll(/\buses:\s*(.+)/g))
        expect(what, file).toMatch(
          /^(?:\.\/\.github\/workflows\/[\w-]+\.yml|[\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+)$/,
        );
  });
  it("release starts for a version's tag only", () => {
    expect(head).toMatch(/^on:\n {2}push:\n {4}tags: \["v\*"\]\n\n/m);
    expect(head).toMatch(/^permissions: \{\}$/m);
    expect(head).toMatch(
      /^concurrency:\n {2}group: release\n {2}cancel-in-progress: false$/m,
    );
    expect(
      having(/pull_request_target|workflow_run|repository_dispatch/),
    ).toEqual([]);
  });
  it("only one job may push images, and only one may publish", () => {
    expect(having(/\bpackages:/)).toEqual(["release.yml release-images"]);
    expect(having(/id-token:/)).toEqual([
      "pages.yml",
      "release.yml release-npm",
    ]);
    expect(having(/: write\b|write-all/)).toEqual([
      "pages.yml",
      "release.yml release-images",
      "release.yml release-npm",
    ]);
    expect(having(/stage publish|npm publish|release\.ts stage/)).toEqual([
      "release.yml release-npm",
    ]);
    expect(having(/release\.ts push/)).toEqual(["release.yml release-images"]);
    for (const name of ["release-images", "release-npm"])
      expect(release[name]).toMatch(
        new RegExp(`^ {4}environment: ${name}$`, "m"),
      );
    expect(having(/^ {4}environment:/m)).toEqual([
      "pages.yml deploy",
      "release.yml release-images",
      "release.yml release-npm",
    ]);
    // GitHub gives id-token only to jobs that ask for it. npm checks the file's name, too.
    expect(release["release-npm"]).toMatch(
      /permissions:\n {6}contents: read\n {6}id-token: write\n {4}\w/,
    );
    expect(release["release-images"]).toMatch(
      /permissions:\n {6}contents: read\n {6}packages: write\n {4}\w/,
    );
  });
  it("only the publish step sees the npm token", () => {
    expect(having(/\bsecrets\b/)).toEqual([
      "release.yml check",
      "release.yml release-npm",
    ]);
    // The first one learns only whether somebody saved it for the whole repository.
    expect(release.check!.match(/.*secrets.*/g)).toEqual([
      "          TOKEN_IN_REPOSITORY: ${{ secrets.NPM_TOKEN != '' }}",
    ]);
    const steps = release["release-npm"]!.split(/^ {6}- /m);
    expect(steps.filter((step) => /secrets/.test(step))).toEqual([
      steps.at(-1),
    ]);
    expect(steps.at(-1)).toMatch(/run: node packages\/cli\/release\.ts stage /);
    expect(steps.at(-1)!.match(/.*secrets.*/g)).toEqual([
      "          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}",
    ]);
  });
  it("no dependency runs next to a right to publish", () => {
    for (const name of ["release-images", "release-npm"]) {
      const job = release[name]!;
      expect(job).not.toMatch(/pnpm|npx|npm (?:ci|i|install|exec|run)\b/);
      expect(job).toMatch(/persist-credentials: false/);
      expect([...job.matchAll(/uses: ([^@\n]+)/g)].map(([, it]) => it)).toEqual(
        ["actions/checkout", "actions/setup-node", "actions/download-artifact"],
      );
    }
    // The script itself has only Node's own modules.
    const script = readFileSync(
      join(import.meta.dirname, "../release.ts"),
      "utf8",
    );
    const modules = [...script.matchAll(/\bfrom "([^"]+)"|\bimport\(/g)].map(
      ([, it]) => it,
    );
    expect(modules.length).toBeGreaterThan(3);
    for (const module of modules) expect(module).toMatch(/^node:/);
  });
  it("what other jobs made cannot replace the script that checks it", () => {
    // Any job of the run can replace an artifact, with other files in it.
    for (const name of ["release-images", "release-npm"]) {
      const steps = release[name]!.split(/^ {6}- /m);
      const downloads = steps.filter((step) => /download-artifact/.test(step));
      expect(downloads).toHaveLength(1);
      expect(downloads[0]).toMatch(
        /^ {10}path: \$\{\{ runner\.temp \}\}\/\w+$/m,
      );
    }
  });
  it("uses no cache, and runs no install script where the package is made", () => {
    const text = Object.values(release).join("");
    const setups = text.split(/^ {6}- /m).filter((step) => /setup-node@/.test(step)); // prettier-ignore
    expect(setups).toHaveLength(5);
    for (const setup of setups) {
      expect(setup).toMatch(/^ {10}package-manager-cache: false$/m);
      expect(setup).not.toMatch(/^ {10}cache:/m);
    }
    // Its tests run in the release too.
    for (const [cache] of read("ci.yml").matchAll(/^ +cache: .*/gm))
      expect(cache.trim()).toBe(
        "cache: ${{ github.ref_type != 'tag' && 'pnpm' || '' }}",
      );
    expect(release.pack!.match(/pnpm install .*/g)).toEqual([
      'pnpm install --frozen-lockfile --ignore-scripts --filter "consent-layer..."',
    ]);
  });
  it("the images are exported before a dependency runs on that machine", () => {
    const steps = jobs("ci.yml").jobs.images!.split(/^ {6}- /m);
    const at = (text: string) => steps.findIndex((step) => step.includes(text));
    const order = ["node e2e/build-images.ts", "node e2e/export-images.ts", "upload-artifact@", "pnpm install", "exec playwright test"].map(at); // prettier-ignore
    expect(order[0]).toBeGreaterThan(0);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Built once: a second build could be another image.
    expect(steps.filter((step) => /build-images|test:images/.test(step))).toHaveLength(1); // prettier-ignore
  });
  it("a job that failed after its upload can run again", () => {
    // GitHub refuses a second artifact with the same name. The last step cannot fail after itself.
    for (const file of ["ci.yml", "release.yml"])
      for (const [name, job] of Object.entries(jobs(file).jobs)) {
        const steps = job.split(/^ {6}- /m);
        for (const step of steps.slice(0, -1))
          if (step.includes("upload-artifact@"))
            expect(step, `${file} ${name}`).toMatch(/^ {10}overwrite: true$/m);
      }
  });
  it("compare with what an earlier job measured, not with what came along", () => {
    const text = Object.values(release).join("");
    const lines = text.match(/^ +(?:api|web|sha256|TESTED|PUSHED|SHA256): .*$/gm); // prettier-ignore
    expect(lines!.map((line) => line.trim())).toEqual([
      "api: ${{ steps.push.outputs.api }}",
      "web: ${{ steps.push.outputs.web }}",
      "TESTED: ${{ toJSON(needs.ci.outputs) }}",
      "sha256: ${{ steps.pack.outputs.sha256 }}",
      "PUSHED: ${{ toJSON(needs.release-images.outputs) }}",
      "TESTED: ${{ toJSON(needs.ci.outputs) }}",
      "SHA256: ${{ needs.pack.outputs.sha256 }}",
      "SHA256: ${{ needs.pack.outputs.sha256 }}",
    ]);
    const ci = jobs("ci.yml");
    for (const image of ["api-amd64", "api-arm64", "web-amd64", "web-arm64"]) {
      expect(ci.head).toContain(
        ` ${image}: { value: "\${{ jobs.images.outputs.${image} }}" }\n`,
      );
      expect(ci.jobs.images).toContain(
        ` ${image}: \${{ steps.export.outputs.${image} }}\n`,
      );
    }
  });
  it("up runs the packed file, and nothing else, on every engine", () => {
    const steps = release.up!.split(/^ {6}- /m);
    const at = (text: string) => steps.findIndex((step) => step.includes(text));
    const check = at('run: echo "$SHA256  flow.tgz" | sha256sum --check --strict\n'); // prettier-ignore
    expect(check).toBeGreaterThan(at("download-artifact@"));
    expect(at("flow.mjs")).toBeGreaterThan(check);
    expect(release.up!.match(/engine: \w+, arch: \w+/g)).toEqual([
      "engine: docker, arch: amd64",
      "engine: docker, arch: arm64",
      "engine: podman, arch: amd64",
    ]);
  });
  it("keep every file as long as GitHub lets a job run again", () => {
    for (const file of ["ci.yml", "release.yml"]) {
      const kept = read(file).match(/(?<=retention-days: ).*/g)!;
      expect(kept).toHaveLength(read(file).match(/upload-artifact@/g)!.length);
      for (const days of kept)
        expect(["30", "${{ github.ref_type == 'tag' && 30 || 1 }}"]).toContain(
          days,
        );
    }
  });
  it("run these commands and no other, and none can fail in silence", () => {
    const lines = (text: string) =>
      text.match(/(?<=^ +(?:- )?)(?:run|if|shell|continue-on-error): .*/gm);
    expect(lines(Object.values(release).join(""))).toEqual([
      "run: node packages/cli/release.ts check",
      'run: node packages/cli/release.ts push "$RUNNER_TEMP/images"',
      'run: pnpm install --frozen-lockfile --ignore-scripts --filter "consent-layer..."',
      'run: pnpm --filter "consent-layer^..." build',
      "run: node packages/cli/release.ts pack package",
      "run: node packages/cli/test/up/build.ts package/consent-layer.tgz",
      'run: echo "$SHA256  flow.tgz" | sha256sum --check --strict',
      "run: node --test --test-force-exit --test-reporter=spec flow.mjs",
      'run: node packages/cli/release.ts stage "$RUNNER_TEMP/package/consent-layer.tgz"',
    ]);
    // Of CI, a release skips nothing.
    const ci = Object.values(jobs("ci.yml").jobs).join("");
    const skips = lines(ci)!.filter((line) => !line.startsWith("run: "));
    expect([...new Set(skips)]).toEqual([
      "if: matrix.engine == 'podman'",
      "if: ${{ !cancelled() }}",
    ]);
    expect(ci).not.toMatch(/\|\| *(?:true|:|exit 0)\b/);
  });
  it("both wait for everything before them", () => {
    const needs = (name: string) =>
      /^ {4}needs: \[?([^\]\n]+)/m.exec(release[name]!)?.[1]?.split(", ");
    expect(needs("ci")).toEqual(["check"]);
    expect(needs("release-images")).toEqual(["check", "ci"]);
    expect(needs("pack")).toEqual(["ci", "release-images"]);
    expect(needs("up")).toEqual(["pack"]);
    expect(needs("release-npm")).toEqual(["pack", "up"]);
    expect(having(/continue-on-error|\balways\(\)/)).toEqual([]);
    expect(Object.values(release).join("")).not.toMatch(/^ {4}if:/m);
  });
  it("give each step of release.ts what it needs, and are no dry run", () => {
    const text = Object.values(release).join("");
    expect(text + head).not.toContain("RELEASE_DRY_RUN");
    const steps = text
      .split(/^ {6}- /m)
      .filter((step) => step.includes("release.ts"));
    expect(
      steps.map((step) => [
        /release\.ts (\w+)/.exec(step)![1],
        [...step.matchAll(/^ {10}(\w+): /gm)].map(([, it]) => it).sort(),
      ]),
    ).toEqual(
      Object.entries(NEEDS).map(([name, env]) => [name, [...env].sort()]),
    );
  });
});
