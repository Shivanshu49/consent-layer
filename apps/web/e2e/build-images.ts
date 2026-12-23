import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ENGINE, imageName } from "./images.ts";

// `node e2e/build-images.ts [amd64|arm64]`: builds both images, for that architecture or for both,
// from a copy of the checkout that has fake secrets where real ones could be. images.spec.ts then looks for them in every layer.
const ROOT = join(import.meta.dirname, "..", "..", "..");
const context = mkdtempSync(join(tmpdir(), "consent-images-"));
const canary = `canary-${randomBytes(16).toString("hex")}`;

const files = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { cwd: ROOT, encoding: "utf8" },
);
for (const file of new Set(files.split("\0").filter(Boolean))) {
  if (!existsSync(join(ROOT, file))) continue;
  mkdirSync(join(context, dirname(file)), { recursive: true });
  cpSync(join(ROOT, file), join(context, file), { verbatimSymlinks: true });
}
for (const file of [
  ".env",
  ".git/config",
  ".npmrc",
  "approver.key",
  "consent.config.json",
  "consent-layer/service.key",
  "apps/api/.env",
  "apps/api/consent-layer/approver.key",
  "apps/api/database.url",
  "apps/api/src/redis.password",
  "apps/api/drizzle/.env",
  "apps/api/drizzle/approver.key~",
  "apps/api/drizzle/dump.sql",
  "apps/api/drizzle/meta/notes.txt",
  "apps/api/env.production",
  "apps/api/debug.log",
  "apps/web/.env.local",
  "apps/web/.env.production",
  "apps/web/app/consent.config.json",
  "apps/web/public/consent-layer/forwarder.key",
  "apps/web/public/session.key",
  "apps/web/public/approver.key.bak",
  "apps/web/public/keys.txt",
  "apps/web/e2e/notes.txt",
  "packages/core/.npmrc",
  "packages/core/secrets.json",
  "packages/core/src/vapid.key",
]) {
  mkdirSync(join(context, dirname(file)), { recursive: true });
  writeFileSync(join(context, file), `SECRET=${canary}\n`);
}

try {
  // One architecture after the other: the second one only copies what the first one built.
  for (const arch of (["amd64", "arm64"] as const).filter(
    (one) => (process.argv[2] ?? one) === one,
  ))
    for (const name of ["api", "web"] as const) {
      console.log(`${name} for ${arch}`);
      execFileSync(
        ENGINE,
        [
          "build",
          "--quiet",
          `--platform=linux/${arch}`,
          // Podman's own format leaves the health check out.
          ...(ENGINE === "podman" ? ["--format=docker"] : []),
          `--file=${join(context, "apps", name, "Dockerfile")}`,
          `--tag=${imageName(name, arch)}`,
          context,
        ],
        {
          stdio: "inherit",
          env: { ...process.env, NPM_TOKEN: canary, DATABASE_URL: canary },
        },
      );
    }
} finally {
  rmSync(context, { recursive: true, force: true });
}
