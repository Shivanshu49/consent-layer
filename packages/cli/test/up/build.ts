import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { pack } from "../pack.ts";

// `node test/up/build.ts`, in packages/cli: builds both images for this machine, packs the package as
// npm would, but with those images and a stack name of its own, once for each test, and bundles the
// tests. test/up/dist then needs only Node and the images.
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
const parts = ["flow", "interrupt", "kill", "trouble"];
for (const part of parts) {
  const stack = join(out, `${part}.json`);
  const folder = join(out, part);
  writeFileSync(
    stack,
    JSON.stringify({
      // Never the real name: its volumes are the ones with your data.
      name: `consent-layer-test-${randomBytes(3).toString("hex")}`,
      images: { ...images, api: id("api"), web: id("web") },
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
await build({
  entryPoints: [...parts, "fixture"].map((name) =>
    join(import.meta.dirname, `${name}.ts`),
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
