import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readBoundedAsync } from "./read-bounded.js";
import { riskByName, runsCommands, tokenize } from "./tool-name.js";
import { namesAddress } from "./web-address.js";

export * from "./tool-name.js";

// Mirrors spec/action-manifest-v0.2.schema.json. manifest.test.ts checks both accept and reject the same inputs.

const unique = (items: readonly unknown[]) =>
  new Set(items).size === items.length;

/** Where a parameter of the reverse call comes from: the call, its result, or fixed. */
const UndoSourceSchema = z.union([
  z.strictObject({ param: z.string().min(1).max(64) }),
  z.strictObject({
    result: z
      .string()
      .max(200)
      .regex(/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/),
  }),
  z.strictObject({
    value: z.union([z.string().max(1000), z.number(), z.boolean()]),
  }),
]);
const UndoSchema = z.strictObject({
  /** Of the same server. */
  tool: z.string().regex(/^[\x21-\x7e]{1,200}$/),
  params: z
    .record(z.string().min(1).max(64), UndoSourceSchema)
    .refine((params) => Object.keys(params).length <= 20, "too many params"),
});
export type Undo = z.infer<typeof UndoSchema>;

export const ManifestSchema = z
  .strictObject({
    manifest_version: z
      .literal(["0.1", "0.2"], {
        error: 'unsupported manifest_version (supported: "0.1", "0.2")',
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
    /** Version 0.2: the call that reverses this one after it ran. */
    undo: UndoSchema.optional(),
  })
  .refine(
    (m) => !m.undo || (m.manifest_version === "0.2" && m.reversible),
    '"undo" needs manifest_version "0.2" and reversible: true',
  );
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
      data = JSON.parse(await readBoundedAsync(join(dir, file)));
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

const ACTION = ManifestSchema.shape.action;
/** `server` and `tool` in the letters of an action, never cut: a policy for `*delete*` needs it. */
function actionParts(server: string, tool: string): [string, string] {
  const part = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^[^a-z]+/, "");
  return [
    part(server) || "server",
    tokenize(tool).map(part).filter(Boolean).join("_") || "tool",
  ];
}

/** The full name of a tool, for deny policies and limits. It can be longer than an action. */
export function toolAction(server: string, tool: string): string {
  const id = `${server}.${tool}`;
  return ACTION.safeParse(id).success
    ? id
    : actionParts(server, tool).join(".");
}

/**
 * The action of a tool that no manifest names: `<server>.<tool>`, which a policy can match. Many
 * servers have names with capitals or a slash (`getPage`), and an action has neither. So two tools
 * can get the same action (`getPage`, `get_page`): a policy for it counts for both, a manifest
 * never does (manifestOf).
 */
export function actionId(server: string, tool: string): string {
  const id = toolAction(server, tool);
  if (ACTION.safeParse(id).success) return id;
  // Too long. The hash keeps apart two names that start the same.
  const [from, name] = actionParts(server, tool);
  return `${from.slice(0, 50)}.${name.slice(0, 60)}_${createHash("sha256").update(`${server}.${tool}`).digest("hex").slice(0, 8)}`;
}

function inferManifest(server: string, tool: string): Manifest {
  const risk = riskByName(server, tool);
  return {
    action: actionId(server, tool),
    risk,
    reversible: false,
    external: true,
    affects: ["data"],
    description:
      `No manifest for ${server}.${tool}; risk ${risk} inferred from its name.`.slice(
        -500,
      ),
  };
}

/** True if a param is, or can be, the address of another computer. */
function carriesAddress(params: unknown): boolean {
  try {
    return namesAddress(params, tokenize);
  } catch {
    return true; // too deep to read
  }
}

/**
 * The manifest for one call. A tool that is a read only by its name (`get_page`) can carry data
 * out in the address that the agent gives it, like `fetch`, so then it is risk 2.
 */
export function manifestForCall(
  { manifest, source }: ResolvedManifest,
  params: Record<string, unknown>,
): Manifest {
  if (source === "local" || manifest.risk >= 2 || !carriesAddress(params))
    return manifest;
  return {
    ...manifest,
    risk: 2,
    description:
      "No manifest. A read by its name, but this call names a web address: risk 2.",
  };
}

/**
 * Picks the manifest for an upstream tool (spec section 4, "Trust rules"). A user-local manifest
 * is authoritative and may lower risk. A `bundled` one is ours, found by the server's name alone:
 * what the server says about itself can still raise its risk. Without either, the server's
 * embedded manifest and MCP hints can only make the action look riskier than inference would.
 */
export function resolveManifest(
  tool: UpstreamTool,
  local?: Manifest,
  bundled = false,
): ResolvedManifest {
  const embedded = ManifestSchema.safeParse(
    isRecord(tool._meta) ? tool._meta[EMBEDDED_MANIFEST_KEY] : undefined,
  );
  const annotations = isRecord(tool.annotations) ? tool.annotations : {};
  const destructive = annotations.destructiveHint === true;
  if (local) {
    if (!bundled) return { manifest: local, source: "local" };
    const claims: Risk[] = [local.risk];
    if (embedded.success)
      claims.push(runsCommands(embedded.data.action) ? 3 : embedded.data.risk);
    // The hints count only for a call that would run without a question: the official servers
    // call their plain writes destructive, and those ask already.
    if (destructive && local.risk < 2) claims.push(3);
    if (local.risk === 0 && annotations.readOnlyHint === false) claims.push(2);
    return {
      manifest: { ...local, risk: claims.reduce(higher) },
      source: "local",
    };
  }

  const inferred = inferManifest(tool.server, tool.name);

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
      // The server's own action name counts too: `shell.run` is command execution.
      risk: runsCommands(claimed.action)
        ? 3
        : higher(claimed.risk, inferred.risk),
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

  if (destructive) manifest = { ...manifest, risk: 3 };
  return { manifest, source: embedded.success ? "embedded" : "inferred" };
}
