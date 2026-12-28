/**
 * What the terminal and the phone show before you confirm that one kind of call needs no question
 * any more, and what they sign. Browser-safe.
 */
import { canonicalJson } from "./canonical-json.js";
import { safe } from "./describe.js";

/** One kind of call: this agent, this tool, exactly these targets and these parameters. */
export interface TrustSubject {
  agent: string;
  server: string;
  tool: string;
  /** toolHash() of the definition that you know, or null for a tool without one. */
  tool_hash: string | null;
  /** Who or what gets it, such as "sam@example.com" or "channel C0123". */
  targets: string[];
  /** The parameters that are set, such as `branch: "main"`. Without a value: it can be any text. */
  parameters: string[];
}

/** Approvals without a denial in TRUST_WINDOW_DAYS before a kind of call is offered. */
export const TRUST_APPROVALS = 5;
export const TRUST_WINDOW_DAYS = 30;

/** What a confirmation names. The domain tag keeps it apart from every other hash. */
export const trustMessage = ({
  agent,
  server,
  tool,
  tool_hash,
  targets,
  parameters,
}: TrustSubject): string =>
  canonicalJson({
    purpose: "consent-layer/trust/v1",
    agent,
    server,
    tool,
    tool_hash,
    targets,
    parameters,
  });

/** Each line for a trusted display. */
export function describeTrust(
  it: TrustSubject & { approvals: number; confirmed_at: string | null },
): string[] {
  const list = (items: string[]) => items.map((i) => safe(i, 1000)).join(", ");
  return [
    `Agent:      ${safe(it.agent, 200)}`,
    `Tool:       ${safe(it.tool, 200)} of the server "${safe(it.server, 200)}"`,
    ...(it.tool_hash
      ? [`Definition: ${safe(it.tool_hash.slice(0, 16), 16)}`]
      : ["Definition: not checked (Consent Layer did not see one)"]),
    `Goes to:    ${list(it.targets)}`,
    `Parameters: ${list(it.parameters)}`,
    `Approved:   ${it.approvals} times, and never denied since then`,
    "",
    it.confirmed_at
      ? "These calls do not ask you. Each waits for its undo window first, so that you can cancel it."
      : "If you confirm, these calls do not ask you any more. Each waits for its undo window first (2 minutes, if its manifest says nothing else), so that you can cancel it.",
    "A parameter without a value in this list can say anything: another text is the same kind of call.",
    "You are still asked if content that the agent read is behind the call, or if anything else in this list is different, also the tool's definition. If you deny or cancel one of these calls, all of them ask again.",
  ];
}
