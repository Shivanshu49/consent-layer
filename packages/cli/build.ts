import {
  chmodSync,
  copyFileSync,
  cpSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

// npx can evict the package after it exits. Each gateway must run with only Node and its manifests.
const { metafile } = await build({
  metafile: true,
  entryPoints: {
    cli: "src/cli.ts",
    gateway: "../gateway/dist/main.js",
    "protected-checks": "../core/dist/protected-checks.js",
  },
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  banner: {
    js: 'import { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url);',
  },
});
chmodSync("dist/cli.mjs", 0o755);
copyFileSync("../../LICENSE", "dist/LICENSE");
cpSync("../gateway/manifests", "dist/manifests", { recursive: true });

// Include each bundled package's own licence. esbuild's legal comments alone can omit it.
const libraries = new Map<string, string>();
for (const input of Object.keys(metafile.inputs)) {
  const dir = input.match(/^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//);
  if (!dir || libraries.has(dir[1]!)) continue;
  const license = readdirSync(dir[1]!).find((name) =>
    /^licen[cs]e(\.\w+)?$/i.test(name),
  );
  if (!license) throw new Error(`Missing licence for ${dir[2]}`);
  libraries.set(
    dir[1]!,
    `${dir[2]}\n\n${readFileSync(join(dir[1]!, license), "utf8")}`,
  );
}
writeFileSync(
  "dist/THIRD-PARTY-NOTICES.txt",
  [...libraries.values()].sort().join("\n\n"),
);
