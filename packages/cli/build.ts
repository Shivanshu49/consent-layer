import {
  chmodSync,
  copyFileSync,
  cpSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { build } from "esbuild";
import { z } from "zod";
import { notices, packageFolders } from "./notices.ts";

// `node build.ts` builds the package. `node build.ts <stack.json> <folder>` builds one for tests,
// with its own images, containers, network and volumes. A built package cannot switch.
const [stackFile = "stack.json", dist = "dist"] = process.argv.slice(2);
const testing = process.argv.length > 2;
const image = z
  .string()
  .regex(
    testing
      ? /^(?:[\w./:-]+@)?sha256:[0-9a-f]{64}$/
      : /^[\w./:-]+@sha256:[0-9a-f]{64}$/,
  );
const stack = z
  .strictObject({
    name: testing
      ? z.string().regex(/^consent-layer-test[a-z0-9-]*$/)
      : z.literal("consent-layer"),
    images: z.strictObject({
      postgres: image,
      redis: image,
      // None before the first release: `up` then says so.
      api: image.nullable(),
      web: image.nullable(),
    }),
  })
  .parse(JSON.parse(readFileSync(stackFile, "utf8")));
if (testing && dist === "dist") throw new Error("A test build needs a folder");

// The package ships everything in dist: leave nothing from an older build there.
rmSync(dist, { recursive: true, force: true });

// npx can evict the package after it exits. Each gateway must run with only Node and its manifests.
const { metafile } = await build({
  metafile: true,
  entryPoints: {
    // Its name is what rule 1c knows it by (core protected-commands.ts).
    "consent-layer": "src/consent-layer.ts",
    gateway: "../gateway/dist/main.js",
    "claude-code": "../gateway/dist/claude-code.js",
    "protected-checks": "../core/dist/protected-checks.js",
  },
  outdir: dist,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  // Messages name the installed command, and the bundled command files start nothing (core command.ts).
  define: {
    CONSENT_LAYER_PACKAGE: "true",
    CONSENT_LAYER_STACK: JSON.stringify(stack),
  },
  banner: {
    js: 'import { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url);',
  },
});
chmodSync(`${dist}/consent-layer.mjs`, 0o755);
// Installed without its extension (core installedCommand): without this file, a package.json in your
// home directory could make node read it as CommonJS, and it would do nothing at all.
writeFileSync(
  `${dist}/package.json`,
  `${JSON.stringify({ name: "consent-layer", type: "module" })}\n`,
);
copyFileSync("../../LICENSE", `${dist}/LICENSE`);
cpSync("../gateway/manifests", `${dist}/manifests`, { recursive: true });

// esbuild's legal comments alone can omit a package's licence.
writeFileSync(
  `${dist}/THIRD-PARTY-NOTICES.txt`,
  notices(packageFolders(Object.keys(metafile.inputs))),
);
