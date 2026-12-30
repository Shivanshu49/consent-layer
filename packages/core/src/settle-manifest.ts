/**
 * Which manifest counts for a call. The gateway reads your own manifests from a folder on your
 * computer, and a program that runs as you can change that folder. So the API and the gateway take
 * from them only what makes a call stricter, until you confirm them like your other rules.
 */
import { canonicalJson } from "./canonical-json.js";
import {
  DEFAULT_UNDO_WINDOW_SEC,
  type Manifest,
  ManifestSchema,
  type ResolvedManifest,
  type UpstreamTool,
  manifestForCall,
  actionId,
  resolveManifest,
  toolAction,
} from "./manifest.js";
import filesystem from "./manifests/filesystem.json" with { type: "json" };
import github from "./manifests/github.json" with { type: "json" };
import gmail from "./manifests/gmail.json" with { type: "json" };
import type { OwnManifests } from "./policy-set.js";
import slack from "./manifests/slack.json" with { type: "json" };
import tilo from "./manifests/tilo.json" with { type: "json" };

/** Ours, for servers named `filesystem`, `github`, `gmail`, `slack` and `tilo`. */
export const BUNDLED_MANIFESTS: ReadonlyMap<string, Manifest> = new Map(
  [...filesystem, ...github, ...gmail, ...slack, ...tilo].map((item) => {
    const manifest = ManifestSchema.parse(item);
    return [manifest.action, manifest];
  }),
);

/**
 * The manifest of a tool: yours, else ours, else what its server says and its name. A manifest
 * counts as it is only for exactly the tool that it names, or that an alias names. For one whose
 * name only becomes the same action (`sendMail`, `send_mail`) it counts where it is stricter, so
 * it never lowers the risk of another tool.
 */
export function manifestOf(
  tool: UpstreamTool,
  { manifests = [], aliases = {} }: OwnManifests = {},
): ResolvedManifest {
  const named = (name: string) => {
    const action = Object.hasOwn(aliases, name) ? aliases[name] : name;
    const own = manifests.find((m) => m.action === action);
    const found = own ?? BUNDLED_MANIFESTS.get(action ?? name);
    return found && resolveManifest(tool, found, !own);
  };
  const name = `${tool.server}.${tool.name}`;
  const exact = named(name);
  if (exact) return exact;
  const plain = resolveManifest(tool);
  const similar = named(actionId(tool.server, tool.name));
  if (!similar) return plain;
  const { action } = similar.manifest;
  const manifest = { ...stricter(similar.manifest, plain.manifest), action };
  return { ...plain, manifest };
}

/** Each field as the stricter of the two has it. The name and the text are those of `floor`. */
export function stricter(claimed: Manifest, floor: Manifest): Manifest {
  const undo = Math.max(
    claimed.undo_window_sec ?? DEFAULT_UNDO_WINDOW_SEC,
    floor.undo_window_sec ?? DEFAULT_UNDO_WINDOW_SEC,
  );
  return {
    ...floor,
    risk: claimed.risk > floor.risk ? claimed.risk : floor.risk,
    external: claimed.external || floor.external,
    reversible: claimed.reversible && floor.reversible,
    affects: [...new Set([...floor.affects, ...claimed.affects])],
    undo_window_sec: undo,
    params_preview: (floor.params_preview ?? []).filter((name) =>
      claimed.params_preview?.includes(name),
    ),
  };
}

export interface SettledManifest {
  manifest: Manifest;
  manifest_source: ResolvedManifest["source"];
  /**
   * The tool's own full name, and the ones that its server and an unconfirmed manifest give it, if
   * the action is another one: your deny policies and limits count for these too.
   */
  also_named?: string[];
  /**
   * `<server>.<tool>` as it is, if the action is neither that nor its alias. A delay policy must
   * match this too: a tool with a similar name, or whose server claims another one, is not the
   * tool that you wrote the policy for.
   */
  exact_name?: string;
  /** An upload that waits for you says something else about this tool. */
  unconfirmed: boolean;
}

/**
 * The manifest that decides one call. `claimed` is what the gateway's files say, `confirmed` what
 * you confirmed, `pending` the uploads that wait for you. If they agree, it is that one. If not, it
 * is the strictest of them, field by field. A program with an SDK has no files, so `pending` is all
 * that tells about a manifest you took back or made stricter, until you confirm that.
 */
export function settleManifest(
  tool: UpstreamTool,
  claimed: Manifest,
  confirmed: OwnManifests,
  params: Record<string, unknown>,
  pending: readonly OwnManifests[] = [],
): SettledManifest {
  const resolved = manifestOf(tool, confirmed);
  const floor = manifestForCall(resolved, params);
  const differs = (m: Manifest) => canonicalJson(m) !== canonicalJson(floor);
  const waiting = pending
    .map((own) => manifestForCall(manifestOf(tool, own), params))
    .filter(differs);
  const claims = [...(differs(claimed) ? [claimed] : []), ...waiting];
  const names = [
    ...new Set([
      toolAction(tool.server, tool.name),
      ...claims.map((m) => m.action),
      resolveManifest(tool).manifest.action,
    ]),
  ].filter((name) => name !== floor.action);
  const exact = `${tool.server}.${tool.name}`;
  const { aliases = {} } = confirmed;
  const alias = Object.hasOwn(aliases, exact) ? aliases[exact] : undefined;
  return {
    manifest: claims.reduce((m, claim) => stricter(claim, m), floor),
    manifest_source: resolved.source,
    ...(names.length > 0 ? { also_named: names } : {}),
    ...(floor.action === exact || floor.action === alias
      ? {}
      : { exact_name: exact }),
    unconfirmed: waiting.length > 0,
  };
}
