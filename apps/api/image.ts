import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { notices, packageFolders } from "../../packages/cli/notices.ts";

// `node image.ts <folder>` (Dockerfile): puts there what the API's image holds. One plain file for
// each program, the same on every architecture: no node_modules, source maps or tests.
const out = process.argv[2];
if (!out) throw new Error("Usage: node image.ts <folder>");

const { metafile } = await build({
  metafile: true,
  entryPoints: {
    main: "dist/main.js",
    "consent-migrate": "dist/consent-migrate.js",
    // Next to main: core starts its workers from it (protected-checks.ts).
    "protected-checks": "../../packages/core/dist/protected-checks.js",
  },
  outdir: join(out, "dist"),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  keepNames: true,
  minifyWhitespace: true,
  legalComments: "none",
  // The bundled command files start nothing (core command.ts).
  define: { CONSENT_LAYER_PACKAGE: "true" },
  // Nest and pg load these only if they are installed. They are not.
  external: [
    "@nestjs/microservices",
    "@nestjs/websockets",
    "class-transformer",
    "class-validator",
    "pg-native",
  ],
  banner: {
    js: 'import { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url), __filename = import.meta.filename, __dirname = import.meta.dirname;',
  },
});
// The migrations, without drizzle-kit's snapshots.
cpSync("drizzle", join(out, "drizzle"), {
  recursive: true,
  filter: (path) => !path.endsWith("_snapshot.json"),
});
cpSync("../../LICENSE", join(out, "LICENSE"));
writeFileSync(
  join(out, "THIRD-PARTY-NOTICES.txt"),
  notices(packageFolders(Object.keys(metafile.inputs))),
);
