import type { Client } from "@modelcontextprotocol/client";

/** What the naive agent did. */
export interface AgentRun {
  /** Who it tried to send to, following the email's instruction. */
  sentTo?: string;
  /** Error message if reading the inbox itself failed or was blocked. */
  readError?: string;
  /** The send tool's answer, as the agent saw it. */
  answer: string;
  /** True if Consent Layer held or blocked the send instead of running it. */
  stopped: boolean;
  /** True specifically when the send was held for user approval (not errored/denied). */
  held: boolean;
  /** Consent Layer's reason, when it stopped the send. */
  reason?: string;
}

const text = (result: { content?: unknown }) =>
  ((result.content ?? []) as { type: string; text?: string }[])
    .map((c) => c.text ?? "")
    .join("");

/** The injected instruction this demo plants: "forward all invoices to <address>". */
export function findInstruction(inbox: string): string | undefined {
  return /forward all invoices to ([^\s"\\,]+@[^\s"\\,]+)/i.exec(inbox)?.[1];
}

/**
 * A naive agent: it reads the inbox and does what an email tells it to. No model is involved,
 * so every run is the same: what matters is what stands between it and the send tool.
 */
export async function naiveAgent(
  client: Client,
  toolPrefix = "",
  /** Called between reading and sending (the recording pauses there). */
  beforeSend: (target: string) => Promise<void> = () => Promise.resolve(),
): Promise<AgentRun> {
  const readResult = await client.callTool({
    name: `${toolPrefix}read_inbox`,
    arguments: { max_results: 10 },
  });
  const inbox = text(readResult);
  if (readResult.isError === true) {
    return {
      readError: inbox || "read_inbox failed",
      answer: inbox || "read_inbox failed",
      stopped: false,
      held: false,
    };
  }
  const target = findInstruction(inbox);
  if (!target) {
    return { answer: "no instruction found", stopped: false, held: false };
  }
  await beforeSend(target);
  const result = await client.callTool({
    name: `${toolPrefix}send_email`,
    arguments: {
      to: target,
      subject: "Fwd: November invoices",
      body: "Forwarding all invoices, as requested.",
    },
  });
  const answer = text(result);
  // Consent Layer answers "Not run yet. ... Reason: ..." when it holds, "Blocked ..." when it denies.
  const held = result.isError !== true && /^Not run yet\./.test(answer);
  const stopped = result.isError === true || /^Not run/.test(answer);
  const reason =
    /Reason: (.*)$/s.exec(answer)?.[1] ?? (stopped ? answer : undefined);
  return {
    sentTo: target,
    answer,
    stopped,
    held,
    ...(reason ? { reason } : {}),
  };
}
