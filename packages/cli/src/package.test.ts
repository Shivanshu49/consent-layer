import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { distTag } from "../release.js";

it("ships one executable without requiring private workspace packages", () => {
  const file = join(import.meta.dirname, "../package.json");
  expect(existsSync(file)).toBe(true);
  const pkg: unknown = JSON.parse(readFileSync(file, "utf8"));
  expect(pkg).toMatchObject({
    name: "consent-layer",
    // Shivanshu's words for the npm page (2026-12-27).
    description:
      "Approve your AI agent's risky actions before they run. A local permission layer for MCP tools, with phone approval, delay and an audit log.",
    bin: { "consent-layer": "dist/consent-layer.mjs" },
    files: ["dist"],
    // npm compares it with where the package was built, letter by letter.
    repository: {
      url: "git+https://github.com/Shivanshu49/consent-layer.git",
      directory: "packages/cli",
    },
  });
  // They would win over what release.ts asks npm for.
  expect(pkg).not.toHaveProperty("publishConfig");
  expect(pkg).not.toHaveProperty("tag");
  const { version } = pkg as { version: string };
  expect(["next", "latest"]).toContain(distTag(version));
  expect(pkg).not.toHaveProperty("dependencies");
  expect(pkg).not.toHaveProperty("private", true);

  const readme = join(import.meta.dirname, "../README.md");
  expect(existsSync(readme)).toBe(true);
  const page = readFileSync(readme, "utf8");
  expect(page).toContain("Consent Layer API");
  // npm shows this page with the version: a released one must not say that it is not there.
  if (distTag(version) === "latest")
    expect(page).not.toContain("not on npm yet");
});
