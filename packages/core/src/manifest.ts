import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

// Mirrors spec/action-manifest.schema.json. manifest.test.ts checks both accept and reject the same inputs.

const unique = (items: readonly unknown[]) =>
  new Set(items).size === items.length;

export const ManifestSchema = z.strictObject({
  manifest_version: z
    .literal("0.1", {
      error: 'unsupported manifest_version (supported: "0.1")',
    })
    .optional(),
  action: z
    .string()
    .max(128)
    .regex(
      /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/,
      "must be a namespaced id like gmail.send",
    ),
  risk: z.literal([0, 1, 2, 3]),
  reversible: z.boolean(),
  undo_window_sec: z.int().min(0).max(86400).optional(),
  external: z.boolean(),
  affects: z
    .array(z.enum(["money", "data", "people", "access"]))
    .refine(unique, "must not contain duplicates"),
  params_preview: z
    .array(z.string().min(1).max(64))
    .refine(unique, "must not contain duplicates")
    .optional(),
  description: z.string().min(1).max(500),
});

export type Manifest = z.infer<typeof ManifestSchema>;
export type Risk = Manifest["risk"];

export class ManifestLoadError extends Error {
  constructor(readonly issues: string[]) {
    super(
      `Invalid manifests:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`,
    );
    this.name = "ManifestLoadError";
  }
}

/**
 * Loads every *.json file in `dir` (non-recursive). A file holds one manifest or an array of them.
 * Throws ManifestLoadError listing every problem: one bad file must stop the gateway, because
 * skipping it would fall back to inferred risk, which can be lower than the file declared.
 */
export async function loadManifests(
  dir: string,
): Promise<Map<string, Manifest>> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort();

  const manifests = new Map<string, Manifest>();
  const sources = new Map<string, string>();
  const issues: string[] = [];

  for (const file of files) {
    let data: unknown;
    try {
      data = JSON.parse(await readFile(join(dir, file), "utf8"));
    } catch (err) {
      issues.push(
        `${file}: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
      );
      continue;
    }

    const items: unknown[] = Array.isArray(data) ? data : [data];
    items.forEach((item, i) => {
      const where = Array.isArray(data) ? `${file}[${i}]` : file;
      const result = ManifestSchema.safeParse(item);
      if (!result.success) {
        for (const issue of result.error.issues) {
          issues.push(
            `${where}: ${issue.path.join(".") || "(root)"}: ${issue.message}`,
          );
        }
        return;
      }
      const { action } = result.data;
      const seenIn = sources.get(action);
      if (seenIn) {
        issues.push(
          `${where}: duplicate action "${action}" (already defined in ${seenIn})`,
        );
        return;
      }
      manifests.set(action, result.data);
      sources.set(action, where);
    });
  }

  if (issues.length > 0) throw new ManifestLoadError(issues);
  return manifests;
}

export const EMBEDDED_MANIFEST_KEY = "consent-layer/manifest";
export const DEFAULT_UNDO_WINDOW_SEC = 120;

/** A tool as an upstream MCP server lists it. Only `server` (from the user's config) is trusted. */
export interface UpstreamTool {
  server: string;
  name: string;
  annotations?: unknown;
  _meta?: unknown;
}

export interface ResolvedManifest {
  manifest: Manifest;
  source: "local" | "embedded" | "inferred";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const higher = (a: Risk, b: Risk): Risk => (a > b ? a : b);

// ponytail: always the default risk 2 until name inference (spec section 5) lands in P1.1/P1.2.
function inferManifest(server: string, tool: string): Manifest {
  return {
    action: `${server}.${tool}`,
    risk: 2,
    reversible: false,
    external: true,
    affects: ["data"],
    description: `No manifest for ${server}.${tool}; using the default risk.`,
  };
}

/**
 * Picks the manifest for an upstream tool (spec section 4, "Trust rules"). A user-local manifest
 * is authoritative and may lower risk. Otherwise the server's embedded manifest and MCP hints can
 * only make the action look riskier than inference would.
 */
export function resolveManifest(
  tool: UpstreamTool,
  local?: Manifest,
): ResolvedManifest {
  if (local) return { manifest: local, source: "local" };

  const inferred = inferManifest(tool.server, tool.name);
  const embedded = ManifestSchema.safeParse(
    isRecord(tool._meta) ? tool._meta[EMBEDDED_MANIFEST_KEY] : undefined,
  );

  let manifest = inferred;
  if (embedded.success) {
    const claimed = embedded.data;
    // Built field by field (never spread): each untrusted claim may only move the safer way.
    // params_preview is dropped: only user-local manifests may un-redact parameters.
    manifest = {
      // A server may not pose as another service to match that service's policies.
      action: claimed.action.startsWith(`${tool.server}.`)
        ? claimed.action
        : inferred.action,
      risk: higher(claimed.risk, inferred.risk),
      external: claimed.external || inferred.external,
      reversible: claimed.reversible && inferred.reversible,
      affects: [...new Set([...claimed.affects, ...inferred.affects])],
      description: `Unverified, from server "${tool.server}": ${claimed.description}`,
      // May lengthen the undo window, never shorten it below the default.
      ...(claimed.undo_window_sec !== undefined &&
      claimed.undo_window_sec > DEFAULT_UNDO_WINDOW_SEC
        ? { undo_window_sec: claimed.undo_window_sec }
        : {}),
    };
  }

  if (isRecord(tool.annotations) && tool.annotations.destructiveHint === true) {
    manifest = { ...manifest, risk: 3 };
  }
  return { manifest, source: embedded.success ? "embedded" : "inferred" };
}
