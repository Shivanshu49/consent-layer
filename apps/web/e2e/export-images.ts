import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ENGINE, engine, imageName } from "./images.ts";

// `node e2e/export-images.ts <folder> <amd64|arm64>`: writes both images as a release pushes them
// (packages/cli/release.ts), and tells the other jobs their digests.
const [folder = "", arch = ""] = process.argv.slice(2);
if (!folder || !/^(?:amd64|arm64)$/.test(arch))
  throw new Error("Usage: node e2e/export-images.ts <folder> <amd64|arm64>");
mkdirSync(folder, { recursive: true });
for (const name of ["api", "web"] as const) {
  const tar = join(folder, `${name}-${arch}.tar`);
  const image = join(folder, `${name}-${arch}`);
  engine("save", `--output=${tar}`, ...(ENGINE === "podman" ? ["--format=docker-archive"] : []), imageName(name, arch)); // prettier-ignore
  execFileSync("skopeo", ["copy", "--quiet", "--dest-compress", `docker-archive:${tar}`, `dir:${image}`], { stdio: "inherit" }); // prettier-ignore
  rmSync(tar);
  const line = `${name}-${arch}=sha256:${createHash("sha256")
    .update(readFileSync(join(image, "manifest.json")))
    .digest("hex")}`;
  console.log(line);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
}
