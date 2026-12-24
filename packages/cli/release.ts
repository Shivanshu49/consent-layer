import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Our own steps of .github/workflows/release.yml. What you do yourself, and what to do if one of them
// fails, is in docs/releasing.md. Two of them run next to a right to publish. No dependency may run
// there, so this file imports only Node's own modules.

const REPO = "Shivanshu49/consent-layer";
const CLI = import.meta.dirname;
const NAMES = ["api", "web"] as const;
const ARCHES = ["amd64", "arm64"] as const;
const IMAGES = NAMES.flatMap((name) =>
  ARCHES.map((arch) => `${name}-${arch}` as const),
);

/** What release.yml gives each step. A step stops if one of them is missing. */
export const NEEDS = {
  check: ["GITHUB_TOKEN", "TOKEN_IN_REPOSITORY"],
  push: ["GHCR_TOKEN", "TESTED"],
  pack: ["PUSHED", "TESTED"],
  stage: ["NODE_AUTH_TOKEN", "SHA256"],
} as const;

export interface Target {
  images: string;
  npm: string;
  github: string;
  dry: boolean;
}
/** Where a release goes. A dry run names two ports, so it can only go to this machine. */
export function target(env: NodeJS.ProcessEnv): Target {
  if (env.RELEASE_DRY_RUN === undefined)
    return {
      images: "ghcr.io/shivanshu49/consent-layer-",
      npm: "https://registry.npmjs.org/",
      github: "https://api.github.com/",
      dry: false,
    };
  const ports = /^(\d{1,5}):(\d{1,5})$/.exec(env.RELEASE_DRY_RUN);
  if (!ports)
    throw new Error("RELEASE_DRY_RUN must be two ports, like 5000:4873.");
  const other = `http://localhost:${ports[2]}/`;
  return {
    images: `localhost:${ports[1]}/shivanshu49/consent-layer-`,
    ...{ npm: other, github: other, dry: true },
  };
}

const hash = (bytes: Buffer | string, algorithm = "sha256") =>
  createHash(algorithm).update(bytes).digest("hex");
const json = (file: string) =>
  JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
/** Shows the command and what it prints. Throws if it fails. */
function show(file: string, args: string[], cwd?: string) {
  console.log(`$ ${file} ${args.join(" ")}`);
  execFileSync(file, args, { cwd, stdio: ["ignore", "inherit", "inherit"] });
}
/** For the jobs after this one. */
const output = (name: string, value: string) =>
  process.env.GITHUB_OUTPUT &&
  appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
/** On the page of the run, where you decide whether to approve. */
function summary(title: string, rows: [string, string][]) {
  const text = [
    `### ${title}\n\n| | |\n| --- | --- |`,
    ...rows.map(([name, value]) => `| ${name} | ${value} |`),
  ].join("\n");
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
}

/** A pre-release goes to `next` and a normal version to `latest`. Nobody can choose. */
export function distTag(version: string): "next" | "latest" {
  const n = "(?:0|[1-9]\\d*)";
  const match = new RegExp(`^${n}\\.${n}\\.${n}(-rc\\.${n})?$`).exec(version);
  if (!match)
    throw new Error(
      `${JSON.stringify(version)} is not a version like 1.2.3 or 1.2.3-rc.1.`,
    );
  return match[1] ? "next" : "latest";
}

function checkRef(ref: string | undefined, version: string, source: string) {
  distTag(version);
  if (ref !== `refs/tags/v${version}`)
    throw new Error(
      `${source} has the version ${version}, so the tag must be v${version}. This run is for ${ref || "no tag"}.`,
    );
}
function ownVersion(ref: string | undefined, root = join(CLI, "..", "..")) {
  const file = "packages/cli/package.json";
  const version = String(json(join(root, file)).version);
  checkRef(ref, version, file);
  return version;
}

/** The tag names the version of its commit, and main itself was that commit once. */
export function checkTag(root: string, ref: string | undefined) {
  const version = ownVersion(ref, root);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
  const commit = git("rev-parse", "HEAD");
  const main = git("rev-list", "--first-parent", "refs/remotes/origin/main");
  if (!main.split("\n").includes(commit))
    throw new Error(
      `The commit ${commit} is not on main. A commit from a merged branch does not count: main never was that commit. Delete the tag, and tag a commit of main.`,
    );
  return { version, commit };
}

const ask = (who: string, url: string, headers?: Record<string, string>) =>
  fetch(url, { headers, signal: AbortSignal.timeout(30_000) }).catch(
    (error: unknown) => {
      throw new Error(
        `${who} does not answer (${String(error)}). Try again later.`,
      );
    },
  );

/** npm never takes a version twice, also not one that was removed. And no npm tag goes back. */
export async function checkFree(npm: string, version: string) {
  const reply = await ask("npm", `${npm}consent-layer`);
  if (reply.status === 404) return;
  if (reply.status !== 200)
    throw new Error(`npm answers ${reply.status}. Try again later.`);
  const {
    versions,
    time,
    "dist-tags": tags,
  } = (await reply.json()) as Record<string, Record<string, string>>;
  if (!versions || !time || !tags)
    throw new Error("npm's answer has no versions.");
  if (Object.hasOwn(versions, version) || Object.hasOwn(time, version))
    throw new Error(
      `npm has ${version} already. A version is published once: a change needs a new version.`,
    );
  const tag = distTag(version);
  const now = tags[tag] ?? version;
  // 1.2.3 is newer than its own release candidates, so there only the first part counts.
  const number = (of: string) =>
    version.includes("-") ? of : of.split("-")[0]!;
  if (number(version).localeCompare(number(now), "en", { numeric: true }) < 0)
    throw new Error(
      `On npm, ${tag} is ${now}, and ${version} is older. Release a higher version. If ${tag} is on the wrong version, correct that first: "If a step fails" in docs/releasing.md.`,
    );
}

interface Environment {
  can_admins_bypass?: boolean;
  protection_rules?: {
    type: string;
    reviewers?: { reviewer?: { login?: string } }[];
  }[];
  deployment_branch_policy?: { custom_branch_policies: boolean } | null;
}
/** GitHub makes a missing environment by itself, without a rule. Then nothing would wait for you. */
export async function checkEnvironments(github: string, token: string) {
  const get = async (path: string): Promise<unknown> => {
    const reply = await ask(
      "GitHub",
      `${github}repos/${REPO}/environments/${path}`,
      {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
      },
    );
    if (reply.status === 404) return undefined;
    if (!reply.ok) throw new Error(`GitHub answers ${reply.status}.`);
    return reply.json();
  };
  for (const name of ["release-images", "release-npm"]) {
    const one = (await get(name)) as Environment | undefined;
    const { branch_policies: refs = [] } = ((await get(
      `${name}/deployment-branch-policies`,
    )) ?? {}) as { branch_policies?: { name: string; type: string }[] };
    const reviewers = one?.protection_rules
      ?.filter(({ type }) => type === "required_reviewers")
      .flatMap((rule) => rule.reviewers ?? [])
      .map(({ reviewer }) => reviewer?.login);
    const wrong = !one
      ? "does not exist"
      : String(reviewers) !== REPO.split("/")[0]
        ? 'does not have you, and only you, under "Required reviewers"'
        : one.can_admins_bypass !== false
          ? "lets administrators bypass its rules"
          : !one.deployment_branch_policy?.custom_branch_policies ||
              refs.length !== 1 ||
              refs[0]!.name !== "v*" ||
              refs[0]!.type !== "tag"
            ? "is not limited to the tags v*"
            : undefined;
    if (wrong)
      throw new Error(
        `The GitHub environment ${name} ${wrong}. Nothing would protect the release. Set it up as in docs/releasing.md.`,
      );
  }
}

/**
 * What another job of this run measured. Only that job can set its outputs, but every job can replace
 * an artifact.
 */
function digests<K extends string>(from: string, keys: readonly K[]) {
  const all = JSON.parse(from) as Record<string, unknown>;
  for (const key of keys)
    if (!/^sha256:[0-9a-f]{64}$/.test(String(all[key])))
      throw new Error(`The job before did not report the digest of ${key}.`);
  return all as Record<K, string>;
}
const digest = (folder: string) =>
  `sha256:${hash(readFileSync(join(folder, "manifest.json")))}`;

/** Pushes the four tested images as two that each have both architectures. */
function push(folder: string, work: string, env: NodeJS.ProcessEnv) {
  const to = target(env);
  const version = ownVersion(env.GITHUB_REF);
  const tested = digests(env.TESTED!, IMAGES);
  // Everything is compared first, so a refusal leaves nothing half done.
  const all = NAMES.map((name) => {
    const index = join(work, name);
    const manifests = ARCHES.map((architecture) => {
      const from = join(folder, `${name}-${architecture}`);
      const found = digest(from);
      if (found !== tested[`${name}-${architecture}`])
        throw new Error(
          `The image ${name} for ${architecture} is not the one that was tested. Nothing was pushed.`,
        );
      const file = join(from, "manifest.json");
      const { mediaType } = json(file);
      const size = readFileSync(file).length;
      cpSync(from, index, { recursive: true });
      // skopeo's names in a folder with more than one image.
      renameSync(
        join(index, "manifest.json"),
        join(index, `${found.slice("sha256:".length)}.manifest.json`),
      );
      const platform = { architecture, os: "linux" };
      return { mediaType, size, digest: found, platform };
    });
    writeFileSync(
      join(index, "manifest.json"),
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.docker.distribution.manifest.list.v2+json",
        manifests,
      }),
    );
    return { name, index, digest: digest(index), tag: `${to.images}${name}:${version}` }; // prettier-ignore
  });

  const auth = join(work, "auth.json");
  const tls = `tls-verify=${!to.dry}`;
  if (!to.dry)
    execFileSync(
      "skopeo",
      ["login", `--authfile=${auth}`, "--username=github", "--password-stdin", "ghcr.io"], // prettier-ignore
      { input: env.GHCR_TOKEN, stdio: ["pipe", "inherit", "inherit"] },
    );
  const account = to.dry ? [] : [`--authfile=${auth}`];
  const there = (tag: string) => {
    const { status, stdout, stderr } = spawnSync(
      "skopeo",
      ["inspect", "--raw", `--${tls}`, ...account, `docker://${tag}`],
      { timeout: 60_000 },
    );
    if (status === 0) return `sha256:${hash(stdout)}`;
    // This token may push. So "denied" means that there is no such package yet, or the push fails too.
    if (/(?:manifest|name) unknown|denied|unauthorized|403 Forbidden/i.test(String(stderr))) return undefined; // prettier-ignore
    throw new Error(
      `The registry does not say whether ${tag} exists. Run this job again later.\n${String(stderr)}`,
    );
  };
  const before = all.map(({ tag, digest }) => {
    const found = there(tag);
    if (found && found !== digest)
      throw new Error(
        `${tag} exists already, with another content (${found}). It was not changed. Images are built only once for a version: run only the failed jobs again, or release a new version.`,
      );
    return found;
  });
  all.forEach(({ name, index, digest, tag }, i) => {
    if (before[i]) console.log(`${tag} is there already.`);
    else
      show("skopeo", ["copy", "--all", "--preserve-digests", `--dest-${tls}`, ...account.map((it) => it.replace("--", "--dest-")), `dir:${index}`, `docker://${tag}`]); // prettier-ignore
    if (there(tag) !== digest)
      throw new Error(`${tag} is not what was pushed. Do not approve npm.`);
    output(name, digest);
  });
  summary(
    `The images of ${version}`,
    all.map(({ tag, digest }) => [`\`${tag}\``, `\`${digest}\``]),
  );
}

/** Packs the npm package for the pushed images, as anybody can download them. */
function pack(folder: string, work: string, env: NodeJS.ProcessEnv) {
  const to = target(env);
  const version = ownVersion(env.GITHUB_REF);
  const pushed = digests(env.PUSHED!, NAMES);
  const tested = digests(env.TESTED!, IMAGES);
  const images: Record<string, string> = {};
  for (const name of NAMES) {
    images[name] = `${to.images}${name}@${pushed[name]}`;
    for (const arch of ARCHES) {
      const dir = join(work, `${name}-${arch}`);
      try {
        show("skopeo", ["copy", "--quiet", "--src-no-creds", `--src-tls-verify=${!to.dry}`, "--override-os=linux", `--override-arch=${arch}`, `docker://${images[name]}`, `dir:${dir}`]); // prettier-ignore
      } catch {
        throw new Error(
          `Nobody can download ${images[name]} without an account. After the first push GitHub keeps an image private: make both public (docs/releasing.md), then run the failed jobs again.`,
        );
      }
      if (digest(dir) !== tested[`${name}-${arch}`])
        throw new Error(`${images[name]} is not the image that was tested.`);
    }
  }
  const stack = join(CLI, "stack.json");
  const before = readFileSync(stack, "utf8");
  try {
    const own = json(stack) as { images: object };
    writeFileSync(
      stack,
      JSON.stringify({ ...own, images: { ...own.images, ...images } }),
    );
    show(process.execPath, ["build.ts"], CLI);
  } finally {
    writeFileSync(stack, before);
  }
  mkdirSync(folder, { recursive: true });
  show("npm", ["pack", `--pack-destination=${resolve(folder)}`], CLI);
  const file = join(folder, "consent-layer.tgz");
  renameSync(join(folder, `consent-layer-${version}.tgz`), file);
  const bytes = readFileSync(file);
  output("sha256", hash(bytes));
  summary(`The npm package ${version}`, [
    ["sha256", `\`${hash(bytes)}\``],
    ["SHASUM", `\`${hash(bytes, "sha1")}\``],
    ...Object.values(images).map((it): [string, string] => ["Image", `\`${it}\``]), // prettier-ignore
  ]);
}

/** Gives npm the tested file. It is public only after you approve it on npmjs.com. */
async function stage(file: string, work: string, env: NodeJS.ProcessEnv) {
  const to = target(env);
  const bytes = readFileSync(file);
  if (hash(bytes) !== env.SHA256)
    throw new Error(
      `This is not the file that was tested. Nothing was sent.\nTested: ${env.SHA256}\nHere:   ${hash(bytes)}`,
    );
  // npm goes by what the file says, not by the tag of this run.
  const own = JSON.parse(
    execFileSync("tar", ["-xzOf", file, "package/package.json"], {
      encoding: "utf8",
    }),
  ) as Record<string, unknown>;
  const version = String(own.version);
  checkRef(env.GITHUB_REF, version, "The tested file");
  if (own.name !== "consent-layer" || own.tag || own.publishConfig)
    throw new Error(
      "The tested file has another name, or chooses its own tag or registry. Nothing was sent.",
    );
  await checkFree(to.npm, version);

  const settings = join(work, "npmrc");
  // npm puts the value in, so it is never in a file. Without a token npm must trust this workflow.
  writeFileSync(
    settings,
    env.NODE_AUTH_TOKEN
      ? `//${new URL(to.npm).host}/:_authToken=\${NODE_AUTH_TOKEN}\n`
      : "",
  );
  const args = ["stage", "publish", resolve(file), `--tag=${distTag(version)}`, "--access=public", `--provenance=${!to.dry}`, `--registry=${to.npm}`, `--userconfig=${settings}`, "--json"]; // prettier-ignore
  console.log(`$ npm ${args.join(" ")}`);
  const run = spawnSync("npm", args, {
    cwd: work,
    encoding: "utf8",
    env: { ...env, npm_config_update_notifier: "false" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const id = /"stageId": "([\w-]+)"/.exec(run.stdout)?.[1];
  if (run.status !== 0 || !id)
    throw new Error(
      'npm did not take the file: its answer is above. Nothing is public. "If a step fails" in docs/releasing.md says what to do.',
    );
  summary(`npm has ${version}, and waits for you`, [
    ["Next", "Staged Packages on npmjs.com: compare the SHASUM, then approve"],
    ["SHASUM", `\`${hash(bytes, "sha1")}\``],
    ["npm tag", `\`${distTag(version)}\``],
    ["Stage ID", `\`${id}\``],
  ]);
}

async function check(env: NodeJS.ProcessEnv) {
  const to = target(env);
  const { version, commit } = checkTag(join(CLI, "..", ".."), env.GITHUB_REF);
  if (env.TOKEN_IN_REPOSITORY !== "false")
    throw new Error(
      "NPM_TOKEN is a secret of the whole repository, so every branch can read it. Delete it there and revoke it on npmjs.com. Only the environment release-npm may have one.",
    );
  await checkEnvironments(to.github, env.GITHUB_TOKEN!);
  await checkFree(to.npm, version);
  summary(`Release ${version}`, [
    ["Commit", `\`${commit}\`, on main`],
    ["npm tag", `\`${distTag(version)}\``],
  ]);
}

if (import.meta.main) {
  const work = mkdtempSync(join(tmpdir(), "consent-release-"));
  try {
    const [step = "", path = ""] = process.argv.slice(2);
    if (!Object.hasOwn(NEEDS, step) || (step !== "check" && !path))
      throw new Error("Usage: node release.ts check | push|pack|stage <path>");
    for (const name of NEEDS[step as keyof typeof NEEDS])
      if (process.env[name] === undefined) throw new Error(`${name} is not set.`); // prettier-ignore
    if (step === "check") await check(process.env);
    else await { push, pack, stage }[step]!(path, work, process.env);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    // GitHub shows this one on the page of the run.
    if (process.env.GITHUB_ACTIONS)
      console.log(`::error::${text.replaceAll("\n", "%0A")}`);
    console.error(text);
    process.exitCode = 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
