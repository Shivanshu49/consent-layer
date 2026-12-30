import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  gatewayHash,
  readKeyFile,
  requestBinding,
  signServiceToken,
} from "@consent-layer/core";
import { apiPort, keys } from "./harness.ts";

export const apiUrl = () => `http://127.0.0.1:${apiPort}`;
type Reply = { status: number; body: unknown };
export interface Signer {
  signServiceToken: typeof signServiceToken;
}
/** v0.1.0 signs approver tokens in another way. */
let other: Signer | undefined;
export const signWith = (signer?: Signer) => (other = signer);
/** Straight to the API with a key file, as the commands and the gateway do. */
export async function call(
  scope: "approver" | "gateway",
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<Reply> {
  const file = scope === "approver" ? "approver.key" : "service.key";
  const token = (other?.signServiceToken ?? signServiceToken)(
    readKeyFile(file, join(keys(), file)),
    scope,
    Date.now(),
    scope === "approver" ? requestBinding(method, path, body) : undefined,
  );
  const reply = await fetch(`${apiUrl()}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await reply.text();
  return { status: reply.status, body: text ? JSON.parse(text) : null };
}
export async function ok(...args: Parameters<typeof call>) {
  const { status, body } = await call(...args);
  assert.ok(status < 300, `${args[1]} ${args[2]}: ${JSON.stringify(body)}`);
  return body;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function ulid(): string {
  let time = "";
  for (let t = Date.now(), i = 0; i < 10; i += 1, t = Math.floor(t / 32))
    time = CROCKFORD[t % 32]! + time;
  return time + [...randomBytes(16)].map((b) => CROCKFORD[b % 32]).join("");
}
const GATEWAY = ulid();
/** Emails to this domain wait for the undo window. Every other one waits for an approval. */
export const LATER = "@later.example";

/** Your own rules, confirmed: emails to LATER are delayed, and ten a minute at most to one address. */
export async function confirmRules() {
  const revision = (await ok("gateway", "POST", "/policies/revisions", {
    gateway_id: GATEWAY,
    policies: [
      {
        ...{ id: "undo-later", effect: "delay", action: "fixture.send_*" },
        when: [{ param: "to", op: "ends_with", value: LATER }],
      },
      {
        ...{ id: "no-rivals", effect: "deny", action: "fixture.send_email" },
        when: [{ param: "to", op: "ends_with", value: "@rival.example" }],
      },
    ],
    limits: [{ id: "few", action: "fixture.send_email", max: 40, per: "hour" }],
  })) as { id: string; content_hash: string };
  const now = (await ok("approver", "GET", "/policies/effective")) as {
    confirmed_revision: string | null;
  };
  await ok("approver", "POST", `/policies/revisions/${revision.id}/confirm`, {
    content_hash: revision.content_hash,
    // v0.1.0 does not know it.
    ...(other ? {} : { against: now.confirmed_revision }),
  });
  await confirmGateways();
}
/** Without this a gateway may propose only 20 calls a minute. */
export async function confirmGateways() {
  const all = (await ok("approver", "GET", "/gateways")) as (Parameters<
    typeof gatewayHash
  >[0] & { confirmed_at?: string | null })[];
  for (const it of all)
    if (!it.confirmed_at)
      await ok("approver", "POST", `/gateways/${it.id}/confirm`, {
        content_hash: gatewayHash(it),
      });
}
/** A call as a gateway proposes it. Risk 0 runs at once, and is in the audit log. */
export async function propose(
  risk: 0 | 2,
  to = `${ulid()}@example.com`,
  more: { undo_window_sec?: number } = {},
) {
  const name = risk ? "send_email" : "read_inbox";
  return (await ok("gateway", "POST", "/actions", {
    id: ulid(),
    gateway_id: GATEWAY,
    ...{ agent: "agent", server: "fixture", tool: name },
    manifest: {
      ...{ action: `fixture.${name}`, risk, reversible: false },
      ...{ external: true, affects: ["people"], params_preview: ["to"] },
      description: "Email.",
      ...more,
    },
    ...{ manifest_source: "local", params: { to, text: "é ✓ \u0001" } },
    ...{ provenance: "agent", kill_switch: false },
    protected_paths: { base_dir: "/work", home_dir: "/home/me", paths: [] },
  })) as { id: string; status: string };
}
/** More than one checkpoint: there is one for every 100 events. */
export async function manyEvents(count: number) {
  for (let left = count; left > 0; left -= 20)
    await Promise.all(
      Array.from({ length: Math.min(left, 20) }, () => propose(0)),
    );
}
