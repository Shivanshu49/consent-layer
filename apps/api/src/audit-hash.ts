import { createHash } from "node:crypto";
import { canonicalJson } from "@consent-layer/core";

/** What the first event names as the hash before it. */
export const GENESIS_HASH = "0".repeat(64);

/** An event as the API shows it. Its details are beside the chain: the payload has their hash. */
export interface ChainedEvent {
  seq: number;
  id: string;
  action_id: string | null;
  event_type: string;
  actor: string;
  agent: string | null;
  source: string;
  payload: Record<string, unknown>;
  occurred_at: string;
  recorded_at: string;
  prev_hash: string;
}

/** The hash covers every field but itself, after the hash of the event before it. */
export const eventHash = ({ prev_hash, ...event }: ChainedEvent): string =>
  createHash("sha256")
    .update(prev_hash + canonicalJson(event))
    .digest("hex");
