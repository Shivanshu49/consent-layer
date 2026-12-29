import { z } from "zod";
import { LimitSchema, PolicySchema } from "./policy.js";
import { RegistryKey } from "./registry.js";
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
   * "github.token" }` names a chmod 600 file in `~/.config/consent-layer/tools`.
   */
  env: z
    .record(
      z.string(),
      z.union([z.string(), z.strictObject({ file: CredentialFileName })]),
    )
    .optional(),
});

/** The MCP client and HTTP itself set these. */
const OWN_HEADER = /^(?:host|connection|content-.*|transfer-encoding|accept|mcp-.*|last-event-id)$/i; // prettier-ignore
const HeaderText = z.string().max(4096).regex(/^[\x20-\x7e]*$/); // prettier-ignore
const HttpServer = z
  .strictObject(
    {
      name: ServerName,
      timeout_sec: TimeoutSec,
      url: z.url({ protocol: /^https?$/ }),
      /** Sent with each request. A token is `{ "file": "docs.token", "prefix": "Bearer " }`. */
      headers: z
        .record(
          z
            .string()
            .regex(/^[A-Za-z0-9-]{1,64}$/)
            .refine((name) => !OWN_HEADER.test(name), "set by the MCP client"),
          z.union([
            HeaderText,
            z.strictObject({
              file: CredentialFileName,
              /** The scheme only: anything else before a token belongs in the file. */
              prefix: z
                .string()
                .regex(/^[A-Za-z][A-Za-z0-9-]{0,19} $/, 'such as "Bearer "')
                .optional(),
            }),
          ]),
        )
        .optional(),
    },
    {
      error: (issue) =>
        issue.code === "unrecognized_keys"
          ? `a remote (url) server takes only "name", "url", "headers" and "timeout_sec". Put its token into a file and name it: "headers": { "Authorization": { "file": "<name>", "prefix": "Bearer " } }`
          : undefined,
    },
  )
  .refine(
    ({ url, headers }) =>
      !Object.values(headers ?? {}).some((v) => typeof v !== "string") ||
      url.startsWith("https:") ||
      /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(url).hostname),
    "a token goes to another computer only over https",
  );

const Servers = z
  .array(z.union([StdioServer, HttpServer]))
  .refine(
    (servers) => new Set(servers.map((s) => s.name)).size === servers.length,
    "server names must be unique",
  );
export type ServerConfig = z.infer<typeof Servers>[number];

/** Where a registry's signed file is. It is all public: the signature says who wrote it. */
const RegistryUrl = z.string().refine((text) => {
  if (!URL.canParse(text)) return false;
  const { protocol, hostname, username, password } = new URL(text);
  return (
    !username &&
    !password &&
    (protocol === "https:" ||
      /^file:\/\/\//.test(text) ||
      (protocol === "http:" && /^(?:127\.0\.0\.1|localhost)$/.test(hostname)))
  );
}, "must be an https address, a file:/// path, or a server on this computer");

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
  /** A registry of reviewed and revoked tool servers (docs/registry.md). */
  registry: z
    .strictObject({ url: RegistryUrl, public_key: RegistryKey })
    .optional(),
  /** Provenance tracking (docs/provenance.md). */
  provenance: z
    .strictObject({
      /** Calls after a read that stay tainted. Omit: until a new user turn. 0: copy detection only. */
      taint_calls: z.int().min(0).max(10_000).optional(),
      /** Minutes without a tool result after which the taint ends. Omit: never. */
      taint_minutes: z.int().min(1).max(10_000).optional(),
    })
    .default({}),
});

/** A standalone hook starts no upstream processes. */
export const HookConfigSchema = GatewayConfigSchema.extend({
  servers: Servers.default([]),
});
