import {
  diffPolicySets,
  gatewayMessage,
  policyMessage,
  reviewLines,
} from "@consent-layer/core/policy-review";
import {
  describeToolReview,
  toolReviewMessage,
} from "@consent-layer/core/tool-review";
import { describeTrust, trustMessage } from "@consent-layer/core/trust-review";
import * as z from "zod/mini";
import { ApiError, api } from "./api";
import { sha256hex } from "./device";

const Id = z.string().check(z.regex(/^[0-9A-HJKMNP-TV-Z]{26}$/));
const DateTime = z.iso.datetime({ offset: true });
const Pending = z.object({ id: Id, proposed_by: Id, created_at: DateTime });
const Gateway = z.object({
  id: Id,
  confirmed: z.boolean(),
  first_seen_at: DateTime,
  last_seen_at: DateTime,
});
const ToolReview = z.object({ ...Pending.shape, server: z.string() });
const texts = z.array(z.string());
const Trust = z.object({
  id: Id,
  agent: z.string(),
  server: z.string(),
  tool: z.string(),
  tool_hash: z.string(),
  targets: texts,
  parameters: texts,
  approvals: z.int(),
  confirmed_at: z.nullable(DateTime),
  content_hash: z.string(),
});
export type Trust = z.infer<typeof Trust>;
export type ToolReview = z.infer<typeof ToolReview>;
export type Pending = z.infer<typeof Pending>;
export type Gateway = z.infer<typeof Gateway>;

// Reject unknown rule fields. The hash must cover exactly what the owner can read.
const param = z.string().check(z.minLength(1), z.maxLength(64));
const condition = z.union([
  z.strictObject({
    param,
    op: z.enum([
      "equals",
      "not_equals",
      "contains",
      "not_contains",
      "starts_with",
      "not_starts_with",
      "ends_with",
      "not_ends_with",
    ]),
    value: z.string().check(z.minLength(1), z.maxLength(256)),
  }),
  z.strictObject({
    param,
    op: z.enum(["gt", "gte", "lt", "lte"]),
    value: z.number(),
  }),
]);
const fields = {
  id: param.check(z.regex(/^[a-z0-9][a-z0-9_-]*$/)),
  action: z.string().check(z.maxLength(128), z.regex(/^[a-z0-9_.*-]+$/)),
};
const policy = z.strictObject({
  ...fields,
  effect: z.enum(["deny", "delay", "ask"]),
  when: z.array(condition).check(z.maxLength(10)),
  reason: z.optional(z.string().check(z.minLength(1), z.maxLength(200))),
  people: z.optional(z.int().check(z.gte(2), z.lte(10))),
});
const per = z.enum(["minute", "hour", "day"]);
const max = z.int().check(z.positive());
const limit = z.union([
  z.strictObject({ ...fields, max, per }),
  z.strictObject({
    ...fields,
    max: z.number().check(z.positive()),
    per,
    sum: param,
  }),
  z.strictObject({
    ...fields,
    max,
    items: z.array(param).check(z.minLength(1), z.maxLength(10)),
  }),
]);
const action = z
  .string()
  .check(z.maxLength(128), z.regex(/^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/));
const undoText = (max: number) => z.string().check(z.maxLength(max));
const undo = z.strictObject({
  tool: z.string().check(z.regex(/^[\x21-\x7e]{1,200}$/)),
  params: z.record(
    param,
    z.union([
      z.strictObject({ param }),
      z.strictObject({ result: undoText(200) }),
      z.strictObject({
        value: z.union([undoText(1000), z.number(), z.boolean()]),
      }),
    ]),
  ),
});
const manifest = z.strictObject({
  manifest_version: z.optional(z.literal(["0.1", "0.2"])),
  action,
  risk: z.literal([0, 1, 2, 3]),
  reversible: z.boolean(),
  undo_window_sec: z.optional(z.int().check(z.nonnegative())),
  external: z.boolean(),
  affects: z.array(z.enum(["money", "data", "people", "access"])),
  params_preview: z.optional(z.array(param)),
  description: z.string().check(z.minLength(1), z.maxLength(500)),
  undo: z.optional(undo),
});
const Revision = z.object({
  ...Pending.shape,
  status: z.enum(["pending", "confirmed", "superseded"]),
  content_hash: z.string().check(z.regex(/^[a-f0-9]{64}$/)),
  confirmed_revision: z.nullable(Id),
  policies: z.array(policy).check(z.maxLength(1000)),
  limits: z.array(limit).check(z.maxLength(1000)),
  manifests: z.optional(z.array(manifest).check(z.maxLength(1000))),
  aliases: z.optional(
    z.record(z.string().check(z.minLength(1), z.maxLength(400)), action),
  ),
});

export const PAGE_SIZE = 20;
export type Section = "Revisions" | "Gateways" | "Tools" | "Trust";
export function readPage(
  section: Section,
  after?: string,
): Promise<(Pending | Gateway | ToolReview | Trust)[]> {
  const page = `limit=${PAGE_SIZE}${after ? `&after=${after}` : ""}`;
  if (section === "Trust")
    return api(
      "GET",
      `/trust?${page}`,
      z.array(Trust).check(z.maxLength(PAGE_SIZE)),
    );
  if (section === "Tools")
    return api(
      "GET",
      `/tools/reviews?${page}`,
      z.array(ToolReview).check(z.maxLength(PAGE_SIZE)),
    );
  return section === "Revisions"
    ? api(
        "GET",
        `/policies/revisions?status=pending&${page}`,
        z.array(Pending).check(z.maxLength(PAGE_SIZE)),
      )
    : api(
        "GET",
        `/gateways?${page}`,
        z.array(Gateway).check(z.maxLength(PAGE_SIZE)),
      );
}

const changed = () =>
  new ApiError(
    409,
    "The revision changed. Reload the list and review it again.",
  );

async function verified(id: string, status: "pending" | "confirmed") {
  const revision = await api("GET", `/policies/revisions/${id}`, Revision);
  if (
    revision.id !== id ||
    revision.status !== status ||
    (await sha256hex(policyMessage(revision))) !== revision.content_hash
  )
    throw changed();
  return revision;
}

/** Ignore the server's diff. Compare two verified sets, even for a rejection. */
export async function readRevision(selected: Pending) {
  const row = await verified(selected.id, "pending");
  if (
    row.proposed_by !== selected.proposed_by ||
    row.created_at !== selected.created_at
  )
    throw changed();
  const against = row.confirmed_revision;
  const active = against
    ? await verified(against, "confirmed")
    : { policies: [], limits: [] };
  return {
    ...reviewLines(row, diffPolicySets(active, row)),
    against,
    hash: row.content_hash,
  };
}

const Definition = z.looseObject({ name: z.string() });
const ToolReviewShown = z.object({
  ...ToolReview.shape,
  content_hash: z.string(),
  tools: z.array(
    z.strictObject({
      definition: Definition,
      previous: z.nullable(Definition),
    }),
  ),
});
/** The definitions as the terminal shows them, and the hash of exactly what is shown. */
export async function readTools(selected: ToolReview) {
  const row = await api(
    "GET",
    `/tools/reviews/${selected.id}`,
    ToolReviewShown,
  );
  const hash = await sha256hex(toolReviewMessage(row));
  if (
    row.id !== selected.id ||
    row.server !== selected.server ||
    hash !== row.content_hash
  )
    throw new ApiError(
      409,
      "The tools changed. Reload the list and review them again.",
    );
  return { tools: describeToolReview(row), hash };
}

/** One kind of call as the terminal shows it, and the hash of exactly what is shown. */
export async function readTrust(id: string) {
  const row = await api("GET", `/trust/${id}`, Trust);
  const hash = await sha256hex(trustMessage(row));
  if (row.id !== id || hash !== row.content_hash)
    throw new ApiError(409, "This changed. Reload the list and read it again.");
  return { trust: describeTrust(row), confirmed: !!row.confirmed_at, hash };
}

/** You are asked about these calls again. It only tightens: no passkey. Returns what it stopped. */
export async function resetTrust(id: string): Promise<number> {
  const { cancelled, failed } = await api(
    "POST",
    `/trust/${id}/reset`,
    z.object({ cancelled: z.int(), failed: z.int() }),
    {},
  );
  return cancelled + failed;
}

export const reviewGateway = (g: Gateway) => sha256hex(gatewayMessage(g));
