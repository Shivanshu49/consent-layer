import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The package folders (`.../node_modules/<name>`) that hold these files. */
export const packageFolders = (files: Iterable<string>): Set<string> =>
  new Set(
    [...files].flatMap(
      (file) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1] ?? [],
    ),
  );

/** What we ship of other people's code: each package's name and its own licence text. */
export function notices(folders: Iterable<string>): string {
  const all = new Set<string>();
  for (const folder of folders) {
    const { name, license } = JSON.parse(
      readFileSync(join(folder, "package.json"), "utf8"),
    ) as { name: string; license?: string };
    const file = readdirSync(folder).find((entry) =>
      /^licen[cs]e([.-]\w+)*$/i.test(entry),
    );
    if (!file && !license) throw new Error(`Missing licence for ${name}`);
    all.add(
      `${name}\n\n${file ? readFileSync(join(folder, file), "utf8") : `Licence: ${license} (the package has no licence file)\n`}`,
    );
  }
  return [...all].sort().join("\n\n");
}
