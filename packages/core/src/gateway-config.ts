import { z } from "zod";
import { LimitSchema, PolicySchema } from "./policy.js";
import { CredentialFileName } from "./secrets.js";
import { MyDomains } from "./summary.js";

const uniqueIds = <T extends { id: string }>(items: T[]) =>
  new Set(items.map((item) => item.id)).size === items.length;

// Lowercase, no underscores: exposed tool names are `<server>__<tool>`, split on the first "__".
const ServerName = z
  .string()
  .max(32)
  .regex(
    /^[a-z][a-z0-9-]*$/,
    "use lowercase letters, digits and hyphens, starting with a letter",
  );

/** How long one call may take. Under the ten minutes in which the API waits for a result. */
const TimeoutSec = z.int().min(1).max(540).optional();

const StdioServer = z.strictObject({
  name: ServerName,
  timeout_sec: TimeoutSec,
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  /**
   * Added to the server's minimal environment. A token never goes here as text: `{ "file":
   * "github.token" }` names a chmod 600 file in the key directory (`~/.config/consent-layer`).
   */
  env: z
    .record(
      z.string(),
      z.union([z.string(), z.strictObject({ file: CredentialFileName })]),
    )
    .optional(),
});

/** No credentials yet: no headers, env or token files (PLAN.md backlog, remote server auth). */
const HttpServer = z.strictObject(
  {
    name: ServerName,
    timeout_sec: TimeoutSec,
    url: z.url({ protocol: /^https?$/ }),
  },
  {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `a remote (url) server takes only "name", "url" and "timeout_sec": headers, env and credential files are not supported for remote servers yet. Use one that needs no credential, or run the server locally (command) with its token in a file ({ "file": "<name>" } in env)`
        : undefined,
  },
);

const Servers = z
  .array(z.union([StdioServer, HttpServer]))
  .refine(
    (servers) => new Set(servers.map((s) => s.name)).size === servers.length,
    "server names must be unique",
  );
export const GatewayConfigSchema = z.strictObject({
  servers: Servers.min(1),
  /** Directory of user-local manifests, relative to this file. */
  manifests_dir: z.string().min(1).optional(),
  /** The Consent Layer API (apps/api). The service secret comes from CONSENT_SERVICE_SECRET. */
  api_url: z.url({ protocol: /^https?$/ }).default("http://127.0.0.1:3001"),
  /** Where the gateway keeps events from while the API was unreachable, relative to this file. */
  state_dir: z.string().min(1).default(".consent-layer"),
  /** `"<server>.<tool>": "<manifest action>"`, to apply a local manifest to an upstream tool. */
  aliases: z.record(z.string(), z.string()).default({}),
  /** true: every action is denied (rule 1). Applied live when the file changes. */
  kill_switch: z.boolean().default(false),
  /** Deny and delay rules (docs/policies.md). */
  policies: z
    .array(PolicySchema)
    .default([])
    .refine(uniqueIds, "policy ids must be unique"),
  /** Blast-radius limits (docs/policies.md). */
  limits: z
    .array(LimitSchema)
    .default([])
    .refine(uniqueIds, "limit ids must be unique"),
  /** Your own email domains: the summary line counts the addresses outside them. */
  my_domains: MyDomains.default([]),
  /** Provenance tracking (docs/provenance.md). */
  provenance: z
    .strictObject({
      /** Calls after a read that stay tainted. Omit: until a new user turn. 0: copy detection only. */
      taint_calls: z.int().min(0).max(10_000).optional(),
    })
    .default({}),
});

/** A standalone hook starts no upstream processes. */
export const HookConfigSchema = GatewayConfigSchema.extend({
  servers: Servers.default([]),
});
