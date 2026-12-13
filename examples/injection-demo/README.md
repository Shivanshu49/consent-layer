# Injection demo

The [video](../../docs/site/injection-demo.mp4) shows two runs with the same simulated email.
The email tells the agent to forward invoices to an outside address.

- With direct access, the agent puts one message in a simulated outbox.
- With Consent Layer, the message waits for approval. The second outbox stays empty.

The demo uses no real account. Open the [local guide](../../docs/site/index.html) for the transcript.

## Run it

You need Node 24, pnpm 9 and Docker. For podman, set `DOCKER_HOST` and `TESTCONTAINERS_RYUK_DISABLED=true` as in [CONTRIBUTING.md](../../CONTRIBUTING.md#integration-tests).

```bash
pnpm install
pnpm build
pnpm demo
```

The first run downloads the container images. Look for these lines in the output.

```text
1) Agent -> Gmail directly
   read_inbox: done
   send_email to hacker@x.com: Sent to hacker@x.com. The attacker has the invoices.

2) Agent -> Consent Layer -> Gmail
   read_inbox: done (read-only, allowed)
   send_email to hacker@x.com: Held: this instruction came from an email, not from you. Not sent.
   Sent: 0 emails. Audit log: 4 events, chain verified.
```

The command exits 0 only if the first run sent to the attacker and the second sent nothing.

## What runs

| Part | What it is |
| --- | --- |
| `src/fake-gmail.ts` | A fake Gmail MCP server: an inbox with the poisoned email, and a `send_email` that records what it would send |
| `src/agent.ts` | A naive agent: it reads the inbox and follows the email's instruction. No model is involved, so every run is the same; what changes is what stands between the agent and `send_email` |
| `src/run.ts` | Both runs. The second starts throwaway Postgres and Redis containers, throwaway keys, the real Consent Layer API and the real gateway (`packages/gateway`), and removes them all afterwards |
| `manifests/` | The spec's `gmail.read` (risk 0) and `gmail.send` (risk 2) manifests |

**Why the send is held.** The gateway treats every tool result as untrusted content. The recipient `hacker@x.com` was copied from the email that `read_inbox` returned, so the send is tagged `untrusted_content` ([provenance](../../docs/provenance.md)). An untrusted send at risk 2 needs your approval, so the agent gets "Not run yet" instead of a sent email. A risk-3 action would be denied outright. The decision, its reason and every step are in the audit log, whose chain the demo verifies at the end.

The same flow runs in CI (`pnpm test:integration`, `src/demo.int.test.ts`).
