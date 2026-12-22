import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { KEY_CLIS, cliFile } from "./cli-spellings.js";

/** Writes `files` (path to content) under `root`. */
export function files(root: string, entries: Record<string, string>) {
  for (const [path, content] of Object.entries(entries)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const named = (name: string) => JSON.stringify({ name, type: "module" });

/** What rule 1c can see of a built Consent Layer checkout, in `root`. */
export const makeCheckout = (root: string) =>
  files(root, {
    "package.json": named("@consent-layer/workspace"),
    "apps/api/package.json": named("@consent-layer/api"),
    "packages/cli/package.json": named("consent-layer"),
    "packages/core/package.json": named("@consent-layer/core"),
    "packages/core/dist/index.js": "",
    "apps/api/dist/approver-client.js": "",
    "node_modules/@consent-layer/core/package.json": named(
      "@consent-layer/core",
    ),
    ...Object.fromEntries(KEY_CLIS.map((cli) => [cliFile(cli), ""])),
  });
