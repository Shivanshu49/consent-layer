import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fakeNpm } from "./fake-npm.ts";
import { exec, serve } from "./pack.ts";

// `IMAGES=<folder> node --test test/release.ts`: the steps of release.yml in their order, with the
// images of apps/web/e2e/export-images.ts, a registry on localhost:5000 and a fake npm. It leaves the
// packed file and its test in test/up/dist.
const CLI = join(import.meta.dirname, "..");
const ROOT = join(CLI, "..", "..");
const IMAGES = process.env.IMAGES!;
const sha256 = (file: string) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
// In CI it is what the jobs that built the images reported, as in a release.
const TESTED =
  process.env.TESTED ??
  JSON.stringify(
    Object.fromEntries(
      ["api-amd64", "api-arm64", "web-amd64", "web-arm64"].map((name) => [
        name,
        `sha256:${sha256(join(IMAGES, name, "manifest.json"))}`,
      ]),
    ),
  );
const { version } = JSON.parse(readFileSync(join(CLI, "package.json"), "utf8")) as { version: string }; // prettier-ignore
const digests = JSON.parse(TESTED) as Record<string, string>;
const REPO = "http://localhost:5000/v2/shivanshu49/consent-layer-";

let work: string;
let npm: Awaited<ReturnType<typeof fakeNpm>>;
before(async () => {
  work = mkdtempSync(join(tmpdir(), "consent-dry-run-"));
  npm = await fakeNpm();
  assert.equal(await inRegistry("api"), undefined, "the registry must be new");
});
after(() => {
  npm.close();
  rmSync(work, { recursive: true, force: true });
  // The one in dist now has the images of this dry run.
  execFileSync(process.execPath, ["build.ts"], { cwd: CLI, stdio: "inherit" });
});
/** The digest that this version has in the registry. */
async function inRegistry(name: string): Promise<string | undefined> {
  const reply = await fetch(`${REPO}${name}/manifests/${version}`, {
    headers: {
      accept:
        "application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json",
    },
  });
  const bytes = Buffer.from(await reply.arrayBuffer());
  if (reply.status === 404) return undefined;
  assert.equal(reply.status, 200, String(bytes));
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}
/** One step of release.yml: its exit code, its text and its outputs. */
async function release(
  step: string,
  path: string,
  env: NodeJS.ProcessEnv,
  script = join(CLI, "release.ts"),
) {
  const file = join(work, "outputs");
  writeFileSync(file, "");
  const { code, stdout, stderr } = await exec(
    process.execPath,
    [script, step, ...(path ? [path] : [])],
    {
      cwd: work,
      env: {
        ...{ PATH: process.env.PATH, HOME: work },
        ...npm.github(),
        GITHUB_REF: `refs/tags/v${version}`,
        GITHUB_OUTPUT: file,
        GITHUB_STEP_SUMMARY: join(work, "summary"),
        RELEASE_DRY_RUN: `5000:${new URL(npm.url).port}`,
        ...env,
      },
    },
  );
  const outputs = Object.fromEntries(
    readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("=") as [string, string]),
  );
  return { code, out: stdout + stderr, outputs };
}
const push = (images = IMAGES, TESTED_ = TESTED) =>
  release("push", images, { GHCR_TOKEN: "", TESTED: TESTED_ });
/** A copy of the tested images that `change` can damage. */
function copied(name: string, change: (folder: string) => void) {
  const folder = join(work, name);
  cpSync(IMAGES, folder, { recursive: true });
  change(folder);
  return folder;
}
const flip = (file: string) => {
  const bytes = readFileSync(file);
  bytes[bytes.length >> 1]! ^= 1;
  writeFileSync(file, bytes);
};
/** The app's biggest layer that the API does not have: skopeo sends a shared one only once. */
const layer = (folder: string) =>
  readdirSync(folder)
    .filter((name) => !existsSync(join(IMAGES, "api-amd64", name)))
    .map((name) => join(folder, name))
    .sort((a, b) => statSync(b).size - statSync(a).size)[0]!;

let failed = false;
const step = (name: string, run: () => Promise<void>) =>
  test(name, async (t) => {
    if (failed) return t.skip("an earlier step failed");
    failed = true;
    await run();
    failed = false;
  });

void step("check: the tag of this version on main, and no other", async () => {
  // A checkout of its own, so that no ref of yours is touched. Main is this commit there.
  const clone = join(work, "clone");
  execFileSync("git", ["clone", "--quiet", "--depth=1", "--no-tags", `file://${ROOT}`, clone]); // prettier-ignore
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: clone, encoding: "utf8" }).trim(); // prettier-ignore
  for (const file of ["release.ts", "package.json"])
    copyFileSync(join(CLI, file), join(clone, "packages", "cli", file));
  git("commit", "--quiet", "--all", "--allow-empty", "-m", "merged");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const script = join(clone, "packages", "cli", "release.ts");
  const good = { GITHUB_TOKEN: "t", TOKEN_IN_REPOSITORY: "false" };
  const check = (env: NodeJS.ProcessEnv = {}) =>
    release("check", "", { ...good, ...env }, script);

  const ok = await check();
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, new RegExp(git("rev-parse", "HEAD")));
  for (const GITHUB_REF of ["refs/tags/v9.9.9", `refs/heads/v${version}`]) {
    const wrong = await check({ GITHUB_REF });
    assert.equal(wrong.code, 1, wrong.out);
    assert.match(wrong.out, new RegExp(`the tag must be v${version}`));
  }
  const token = await check({ TOKEN_IN_REPOSITORY: "true" });
  assert.equal(token.code, 1, token.out);
  assert.match(token.out, /secret of the whole repository/);
  npm.environments["release-npm"]!.protection_rules = [];
  const open = await check();
  assert.equal(open.code, 1, open.out);
  assert.match(open.out, /release-npm does not have you/);
  npm.environments["release-npm"] = npm.environments["release-images"];
  npm.versions = [version];
  const old = await check();
  assert.equal(old.code, 1, old.out);
  assert.match(old.out, /npm has .* already/);
  npm.versions = [];
  git("commit", "--quiet", "--allow-empty", "-m", "not merged");
  const branch = await check();
  assert.equal(branch.code, 1, branch.out);
  assert.match(branch.out, /is not on main/);
});

void step("push: only the images that were tested", async () => {
  const other = copied("other", (folder) =>
    flip(join(folder, "web-arm64", "manifest.json")),
  );
  const wrong = await push(other);
  assert.equal(wrong.code, 1, wrong.out);
  assert.match(wrong.out, /web for arm64 is not the one that was tested/);
  // A job that did not run has no output.
  for (const tested of [
    "{}",
    JSON.stringify({ ...digests, "api-arm64": "" }),
  ]) {
    const none = await push(IMAGES, tested);
    assert.equal(none.code, 1, none.out);
    assert.match(none.out, /did not report the digest/);
  }
  assert.equal(await inRegistry("api"), undefined);
  assert.equal(await inRegistry("web"), undefined);
});

let pushed: Record<string, string>;
void step("push: a failure between the images, then once more", async () => {
  // The manifest is right, but a layer of the second image is not.
  const other = copied("damaged", (folder) =>
    flip(layer(join(folder, "web-amd64"))),
  );
  const cut = await push(other);
  assert.equal(cut.code, 1, cut.out);
  const api = await inRegistry("api");
  assert.ok(api);
  assert.equal(await inRegistry("web"), undefined);

  const again = await push();
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /consent-layer-api:\S+ is there already/);
  assert.deepEqual(again.outputs, {
    api,
    web: await inRegistry("web"),
  });
  const third = await push();
  assert.equal(third.code, 0, third.out);
  assert.deepEqual(third.outputs, again.outputs);
  pushed = again.outputs;
});

void step("push: stops if the registry does not say what it has", async () => {
  const registry = await serve((request) =>
    request === "GET /v2/" ? { body: {} } : { status: 500, body: {} },
  );
  const { code, out } = await release("push", IMAGES, {
    ...{ GHCR_TOKEN: "", TESTED },
    RELEASE_DRY_RUN: `${new URL(registry.url).port}:${new URL(npm.url).port}`,
  });
  registry.close();
  assert.equal(code, 1, out);
  assert.match(out, /does not say whether .* exists/);
  assert.deepEqual(registry.calls.filter((call) => !call.startsWith("GET ")), []); // prettier-ignore
});

void step("push: never another content for the same version", async () => {
  // As after "Re-run all jobs": the images were built again.
  const other = copied("rebuilt", (folder) => {
    renameSync(join(folder, "web-amd64"), join(folder, "swap"));
    renameSync(join(folder, "api-amd64"), join(folder, "web-amd64"));
    renameSync(join(folder, "swap"), join(folder, "api-amd64"));
  });
  const { code, out } = await push(
    other,
    JSON.stringify({
      ...digests,
      "api-amd64": digests["web-amd64"],
      "web-amd64": digests["api-amd64"],
    }),
  );
  assert.equal(code, 1, out);
  assert.match(out, /exists already, with another content/);
  assert.equal(await inRegistry("api"), pushed.api);
  assert.equal(await inRegistry("web"), pushed.web);
});

const file = join("package", "consent-layer.tgz");
let packed: string;
void step("pack: with the images that everybody can download", async () => {
  const before = readFileSync(join(CLI, "stack.json"), "utf8");
  const pack = (env: NodeJS.ProcessEnv = {}) =>
    release("pack", "package", { PUSHED: JSON.stringify(pushed), TESTED, ...env }); // prettier-ignore
  const missing = `sha256:${"0".repeat(64)}`;
  const gone = await pack({ PUSHED: JSON.stringify({ ...pushed, web: missing }) }); // prettier-ignore
  assert.equal(gone.code, 1, gone.out);
  assert.match(gone.out, /Nobody can download .* make both public/);
  const other = await pack({ TESTED: JSON.stringify({ ...digests, "web-arm64": missing }) }); // prettier-ignore
  assert.equal(other.code, 1, other.out);
  assert.match(other.out, /is not the image that was tested/);
  assert.ok(!existsSync(join(work, file)));

  const { code, out, outputs } = await pack();
  assert.equal(code, 0, out);
  packed = outputs.sha256!;
  assert.equal(packed, sha256(join(work, file)));
  assert.equal(readFileSync(join(CLI, "stack.json"), "utf8"), before);
  const { stdout } = spawnSync("tar", ["-xzOf", join(work, file), "package/dist/consent-layer.mjs"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); // prettier-ignore
  for (const [name, digest] of Object.entries(pushed))
    assert.ok(stdout.includes(`"localhost:5000/shivanshu49/consent-layer-${name}@${digest}"`), name); // prettier-ignore
});

void step("stage: npm gets the tested file, and waits", async () => {
  npm.token = "npm_of_the_owner";
  const stage = (SHA256: string, path = file) =>
    release("stage", path, { SHA256, NODE_AUTH_TOKEN: npm.token });
  mkdirSync(join(work, "other"), { recursive: true });
  const other = join(work, "other", "consent-layer.tgz");
  copyFileSync(join(work, file), other);
  flip(other);
  const wrong = await stage(packed, other);
  assert.equal(wrong.code, 1, wrong.out);
  assert.match(wrong.out, /not the file that was tested/);
  assert.equal(npm.staged.size, 0);

  const { code, out } = await stage(packed);
  assert.equal(code, 0, out);
  assert.ok(!out.includes(npm.token));
  // In a dry run there is nobody to sign it.
  assert.match(out, / --provenance=false /);
  const [[id, staged]] = [...npm.staged] as [[string, object]];
  const tag = version.includes("-") ? "next" : "latest";
  assert.deepEqual(staged, { version, tag, sha256: packed });
  assert.equal(npm.tags.latest, "0.0.0-stage");
  // Again, for example after a lost answer: npm has it, and nothing changes.
  assert.equal((await stage(packed)).code, 1);
  npm.approve(id);
  assert.equal(npm.tags[tag], version);
  assert.equal((await stage(packed)).code, 1);
});

void step(
  "up: its test takes this very file, and never starts where Consent Layer is",
  async () => {
    execFileSync(process.execPath, [join(CLI, "test", "up", "build.ts"), join(work, file)], { stdio: "inherit" }); // prettier-ignore
    const dist = join(CLI, "test", "up", "dist");
    assert.equal(sha256(join(dist, "flow.tgz")), packed);
    // At its end, it removes everything with the real name. Here the engines only write down what they
    // are asked, and one volume is there. No other program is in reach, so never a real engine.
    const bin = join(work, "bin");
    const asked = join(work, "asked");
    mkdirSync(bin);
    for (const tool of ["sh", "tar", "gzip"])
      symlinkSync(execFileSync("which", [tool], { encoding: "utf8" }).trim(), join(bin, tool)); // prettier-ignore
    for (const engine of ["docker", "podman"])
      writeFileSync(
        join(bin, engine),
        `#!/bin/sh
echo "$*" >> "${asked}"
case "$*" in "volume ls"*) echo consent-layer_pgdata ;; esac
`,
        { mode: 0o755 },
      );
    for (const [GITHUB_ACTIONS, message, looks] of [
      ["", /never here/, 0],
      ["true", /Consent Layer is on this machine/, 3],
    ] as const) {
      writeFileSync(asked, "");
      const { code, stderr } = await exec(process.execPath, ["flow.mjs"], {
        cwd: dist,
        env: { PATH: bin, HOME: work, GITHUB_ACTIONS },
      });
      assert.equal(code, 1);
      assert.match(stderr, message);
      const calls = readFileSync(asked, "utf8").split("\n").filter(Boolean);
      assert.equal(calls.length, looks, calls.join());
      for (const call of calls)
        assert.match(call, /^(?:ps|volume ls|network ls) /);
    }
  },
);
