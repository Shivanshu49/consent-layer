import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";

// Lowercase, no underscores: exposed tool names are `<server>__<tool>`, split on the first "__".
const ServerName = z
  .string()
  .max(32)
  .regex(
    /^[a-z][a-z0-9-]*$/,
    "use lowercase letters, digits and hyphens, starting with a letter",
  );

const StdioServer = z.strictObject({
  name: ServerName,
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
});

const HttpServer = z.strictObject({
  name: ServerName,
  url: z.url({ protocol: /^https?$/ }),
});

export const ConfigSchema = z.strictObject({
  servers: z
    .array(z.union([StdioServer, HttpServer]))
    .min(1)
    .refine(
      (servers) => new Set(servers.map((s) => s.name)).size === servers.length,
      "server names must be unique",
    ),
  /** Directory of user-local manifests, relative to this file. */
  manifests_dir: z.string().min(1).optional(),
  /** `"<server>.<tool>": "<manifest action>"`, to apply a local manifest to an upstream tool. */
  aliases: z.record(z.string(), z.string()).default({}),
});

export type ServerConfig =
  z.infer<typeof StdioServer> | z.infer<typeof HttpServer>;
export type Config = z.infer<typeof ConfigSchema> & {
  /** Directory of the config file. Relative paths and stdio servers resolve against it. */
  dir: string;
};

export async function loadConfig(path: string): Promise<Config> {
  const file = resolve(path);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    throw new Error(
      `Cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  const result = ConfigSchema.safeParse(raw);
  if (!result.success)
    throw new Error(`Invalid ${file}:\n${z.prettifyError(result.error)}`);

  const dir = dirname(file);
  const { manifests_dir } = result.data;
  return {
    ...result.data,
    dir,
    ...(manifests_dir ? { manifests_dir: resolve(dir, manifests_dir) } : {}),
  };
}
