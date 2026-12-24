import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { pack } from "../pack.ts";

// `node test/up/build.ts`, in packages/cli: builds both images for this machine, packs the package as
// npm would, but with those images and a stack name of its own, once for each test, and bundles the
// tests. test/up/dist then needs only Node and the images.
// `node test/up/build.ts <file>` prepares `flow` for the packed file of a release (release.yml) instead.
const release = process.argv[2];
const root = join(import.meta.dirname, "..", "..");
const out = join(import.meta.dirname, "dist");
const engine = process.env.DOCKER_HOST?.includes("podman")
  ? "podman"
  : "docker";
const arch = process.arch === "x64" ? "amd64" : process.arch;
const id = (name: string) =>
  `sha256:${execFileSync(
    engine,
    [
      "image",
      "inspect",
      "--format={{.Id}}",
      `localhost/consent-layer-test/${name}:${arch}`,
    ],
    { encoding: "utf8" },
  )
    .trim()
    .replace(/^sha256:/, "")}`;

if (!release)
  execFileSync(
    process.execPath,
    [join(root, "..", "..", "apps", "web", "e2e", "build-images.ts"), arch],
    { stdio: "inherit" },
  );
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const { images } = (
  await import("../../stack.json", { with: { type: "json" } })
).default;

/** The API's image with one more migration: what a later version would be. Returns its name. */
function later(name: string, statements: string): string {
  const context = mkdtempSync(join(tmpdir(), "consent-later-"));
  const drizzle = join(context, "drizzle");
  cpSync(join(root, "..", "..", "apps", "api", "drizzle"), drizzle, {
    recursive: true,
  });
  const file = join(drizzle, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as {
    entries: { idx: number; when: number; tag: string }[];
  };
  const last = journal.entries.at(-1)!;
  const tag = "9999_later";
  journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1, tag }); // prettier-ignore
  writeFileSync(file, JSON.stringify(journal));
  writeFileSync(join(drizzle, `${tag}.sql`), statements);
  const tagged = (image: string) =>
    `localhost/consent-layer-test/${image}:${arch}`;
  writeFileSync(
    join(context, "Dockerfile"),
    `FROM ${tagged("api")}\nCOPY drizzle/ /app/drizzle/\n`,
  );
  execFileSync(engine, ["build", "-t", tagged(name), context], {
    stdio: "inherit",
  });
  rmSync(context, { recursive: true });
  return name;
}
const next = "create table later (a int);\n--> statement-breakpoint\ninsert into later values (1);"; // prettier-ignore
const versions: Record<string, string> = release
  ? {}
  : {
      "": "api",
      ".next": later("api-next", next),
      ".broken": later(
        "api-broken",
        `${next}\n--> statement-breakpoint\ndelete from actions where 1 / 0 = 1;`,
      ),
    };

// Each has a stack of its own, so they can run at the same time.
const all = {
  ...{ flow: "flow", interrupt: "interrupt", kill: "kill", trouble: "trouble" },
  ...{ upgrade: "upgrade", "upgrade-fails": "upgrade-fails" },
  ...{ "upgrade-kill1": "upgrade-kill", "upgrade-kill2": "upgrade-kill" },
  ...{ "upgrade-kill3": "upgrade-kill", "upgrade-kill4": "upgrade-kill" },
  "upgrade-full": "upgrade-full",
  ...{ rotate: "rotate", "rotate-old": "rotate-old" },
  ...{ "rotate-kill1": "rotate-kill", "rotate-kill2": "rotate-kill" },
  ...{ "rotate-kill3": "rotate-kill", "rotate-kill4": "rotate-kill" },
  ...{ "delete-data1": "delete-data", "delete-data2": "delete-data" },
};
const parts: Record<string, string> = release ? { flow: "flow" } : all;
if (release) {
  copyFileSync(release, join(out, "flow.tgz"));
  // A release has the real name. The harness runs it only on GitHub's machines.
  writeFileSync(join(out, "flow.json"), '{ "name": "consent-layer" }\n');
}
for (const part of Object.keys(parts)) {
  // Never the real name: its volumes are the ones with your data.
  const name = `consent-layer-test-${randomBytes(3).toString("hex")}`;
  for (const [version, api] of Object.entries(versions))
    if (!version || part === "upgrade-fails")
      makePackage(`${part}${version}`, name, api);
}
function makePackage(part: string, name: string, api: string) {
  const stack = join(out, `${part}.json`);
  const folder = join(out, part);
  writeFileSync(
    stack,
    JSON.stringify({
      name,
      images: { ...images, api: id(api), web: id("web") },
    }),
  );
  mkdirSync(folder);
  execFileSync(process.execPath, ["build.ts", stack, join(folder, "dist")], {
    cwd: root,
    stdio: "inherit",
  });
  for (const file of ["package.json", "README.md"])
    copyFileSync(join(root, file), join(folder, file));
  renameSync(pack(folder, folder), join(out, `${part}.tgz`));
  rmSync(folder, { recursive: true });
}
// A test runs the steps in it.
copyFileSync(join(root, "..", "..", "docs", "up.md"), join(out, "up.md"));
await build({
  entryPoints: Object.entries({ ...parts, fixture: "fixture" }).map(
    ([part, file]) => ({
      in: join(import.meta.dirname, `${file}.ts`),
      out: part,
    }),
  ),
  outdir: out,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  banner: {
    js: 'import { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url);',
  },
});
