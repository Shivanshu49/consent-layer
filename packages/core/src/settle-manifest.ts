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
  actionId,
  manifestForCall,
  resolveManifest,
} from "./manifest.js";
import filesystem from "./manifests/filesystem.json" with { type: "json" };
import github from "./manifests/github.json" with { type: "json" };
import gmail from "./manifests/gmail.json" with { type: "json" };
import type { OwnManifests } from "./policy-set.js";
import slack from "./manifests/slack.json" with { type: "json" };

/** Ours, for servers named `filesystem`, `github`, `gmail` and `slack`. */
export const BUNDLED_MANIFESTS: ReadonlyMap<string, Manifest> = new Map(
  [...filesystem, ...github, ...gmail, ...slack].map((item) => {
    const manifest = ManifestSchema.parse(item);
    return [manifest.action, manifest];
  }),
);

/** The manifest of a tool: yours, else ours, else what its server says and its name. */
export function manifestOf(
  tool: UpstreamTool,
  { manifests = [], aliases = {} }: OwnManifests = {},
): ResolvedManifest {
  const id = actionId(tool.server, tool.name);
  const alias = [`${tool.server}.${tool.name}`, id].find((name) =>
    Object.hasOwn(aliases, name),
  );
  const action = alias === undefined ? id : aliases[alias];
  const own = manifests.find((m) => m.action === action);
  return own
    ? resolveManifest(tool, own)
    : resolveManifest(tool, BUNDLED_MANIFESTS.get(action ?? id), true);
}

/** Each field as the stricter of the two has it. The name and the text are those of `floor`. */
function stricter(claimed: Manifest, floor: Manifest): Manifest {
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
  /** The name that an unconfirmed manifest gives the tool: your deny policies count for it too. */
  also_named?: string;
  /** The gateway has a manifest for this tool that you did not confirm. */
  unconfirmed: boolean;
}

/**
 * The manifest that decides one call. `claimed` is what the gateway's files say, `confirmed` what
 * you confirmed. If they agree, it is that one. If not, it is the stricter of both, field by field.
 */
export function settleManifest(
  tool: UpstreamTool,
  claimed: Manifest,
  confirmed: OwnManifests,
  params: Record<string, unknown>,
): SettledManifest {
  const resolved = manifestOf(tool, confirmed);
  const floor = manifestForCall(resolved, params);
  if (canonicalJson(claimed) === canonicalJson(floor))
    return {
      manifest: floor,
      manifest_source: resolved.source,
      unconfirmed: false,
    };
  return {
    manifest: stricter(claimed, floor),
    manifest_source: resolved.source,
    ...(claimed.action === floor.action ? {} : { also_named: claimed.action }),
    unconfirmed: true,
  };
}
