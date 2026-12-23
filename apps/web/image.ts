import {
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { notices } from "../../packages/cli/notices.ts";

// `node image.ts <folder>` (Dockerfile), after `next build` in container mode: puts there
// what the app's image holds, which is Next's standalone server, the public files and licences.
const out = process.argv[2];
if (!out) throw new Error("Usage: node image.ts <folder>");
const app = join(out, "apps", "web");
const built = join(app, ".next");

cpSync(".next/standalone", out, { recursive: true, verbatimSymlinks: true });
cpSync(".next/static", join(built, "static"), { recursive: true });
cpSync("public", join(app, "public"), { recursive: true });
cpSync("../../LICENSE", join(out, "LICENSE"));

// Next's image optimizer is off (next.config.ts): leave out sharp, whose binaries are for the
// architecture of this build only, and the packages that only sharp uses.
const store = join(out, "node_modules", ".pnpm");
for (const name of readdirSync(store))
  if (/^(?:sharp|@img\+[\w-]+|detect-libc|semver)@/.test(name))
    rmSync(join(store, name), { recursive: true });
const list = () => readdirSync(out, { recursive: true, encoding: "utf8" });
for (const file of list()) {
  const path = join(out, file);
  // existsSync follows links: a link to a package that is gone goes too.
  if (/\.(?:map|nft\.json)$/.test(file) || !existsSync(path)) rmSync(path);
}

// Next makes keys at build time, for draft mode and server actions. The app uses neither. In an
// image that anyone can download they are no secret, and a request with the first one
// (x-prerender-revalidate) skips proxy.ts, its Host check and its headers, and can use up the
// server's memory. `false` is a value that no header or cookie can be equal to.
const actions = readFileSync(
  join(built, "server", "server-reference-manifest.json"),
  "utf8",
);
const { node, edge } = JSON.parse(actions) as Record<string, object>;
if (Object.keys({ ...node, ...edge }).length)
  throw new Error("A server action needs a key of its own, made at start");
for (const file of [
  "prerender-manifest.json",
  "server/preview-props.json",
  "server/server-reference-manifest.json",
  "server/server-reference-manifest.js",
]) {
  const path = join(built, file);
  const text = readFileSync(path, "utf8");
  const without = text.replace(
    /(\\?"(?:previewMode\w+|encryptionKey)\\?":\s*)\\?"[\w+/=]+\\?"/g,
    "$1false",
  );
  if (without === text) throw new Error(`${file}: no key where Next had one`);
  writeFileSync(path, without);
}

// Next holds other packages too, each in a folder with its licence, but the server's copy leaves
// the licences out: take them from where it was installed. react, next and zod are also in the pages.
const source = (folder: string) => join("..", "..", folder);
const readPackage = (folder: string) =>
  JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as object;
writeFileSync(
  join(out, "THIRD-PARTY-NOTICES.txt"),
  notices([
    ...list()
      .filter((file) => file.endsWith("/package.json"))
      .map((file) => source(file.slice(0, -"/package.json".length)))
      .filter((folder) => folder.includes("node_modules"))
      .filter((folder) => "name" in readPackage(folder)),
    join("node_modules", "zod"),
  ]),
);
