#!/usr/bin/env node
/**
 * The load test: what does Consent Layer add to a tool call, and how many can it take? Real
 * processes: Postgres, Redis, the API, the gateway and a tool server that answers at once.
 * `pnpm load-test` prints the tables of docs/performance.md.
 */
import { writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  readKeyFile,
  requestBinding,
  signServiceToken,
} from "@consent-layer/core";
import type { CallToolResult, Client } from "@modelcontextprotocol/client";
import { AuditVerifySchema } from "./run.js";
import {
  FAKE_GMAIL,
  GATEWAY_MAIN,
  MANIFESTS,
  connect,
  startStack,
} from "./stack.js";

export interface Row {
  call: string;
  at_once: number;
  calls: number;
  /** Milliseconds. */
  p50: number;
  p95: number;
  p99: number;
  max: number;
  per_second: number;
  /** The answers that were not the expected ones, or the errors. */
  wrong: string[];
}

/** `calls` calls, `at_once` of them on their way at any time. */
async function measure(
  call: string,
  at_once: number,
  calls: number,
  one: () => Promise<string | undefined>,
): Promise<Row> {
  const times: number[] = [];
  const wrong: string[] = [];
  let left = calls;
  const start = performance.now();
  await Promise.all(
    Array.from({ length: at_once }, async () => {
      while (left > 0) {
        left -= 1;
        const sent = performance.now();
        const other = await one().catch(String);
        times.push(performance.now() - sent);
        if (other !== undefined) wrong.push(other);
      }
    }),
  );
  const seconds = (performance.now() - start) / 1000;
  times.sort((a, b) => a - b);
  const at = (share: number) =>
    times[Math.min(times.length - 1, Math.floor(times.length * share))]!;
  return {
    call,
    at_once,
    calls,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: times.at(-1)!,
    per_second: calls / seconds,
    wrong,
  };
}

/** Finished actions of the last year, each to somebody else. */
const oldActions = (count: number) => `
  insert into actions (id, agent, server, tool, action, risk, provenance, decision, rule_id, reason,
    status, params_preview, recipients, limit_params, created_at, updated_at, finished_at)
  select '00' || lpad(i::text, 24, '0'), 'naive-agent', 'gmail', 'send_email', 'gmail.send', 2,
    'agent', 'ASK', 'risk_tier', 'medium-risk action (tier 2) needs your approval', 'done',
    '{"to": "somebody@example.com"}', array[md5(i::text)], '{}', at, at, at
  from generate_series(1, ${count}) i, lateral (select now() - i * interval '5 minutes' as at) t;
  analyze actions`;

export async function loadTest({
  calls = 300,
  atOnce = [1, 10, 50],
  old = 100_000,
}: { calls?: number; atOnce?: number[]; old?: number } = {}) {
  // The limits for each gateway stop a run like this one after 600 calls in a minute.
  const stack = await startStack({
    PROPOSALS_PER_MIN: "100000",
    UNCONFIRMED_PROPOSALS_PER_MIN: "100000",
    UNCONFIRMED_PROPOSALS_GLOBAL_PER_MIN: "100000",
  });
  const clients: Client[] = [];
  try {
    const { apiUrl, baseEnv, keys, work } = stack;
    const config = join(work, "consent.config.json");
    writeFileSync(
      config,
      JSON.stringify({
        servers: [
          { name: "gmail", command: process.execPath, args: [FAKE_GMAIL] },
        ],
        manifests_dir: MANIFESTS,
        aliases: {
          "gmail.read_inbox": "gmail.read",
          "gmail.send_email": "gmail.send",
        },
        api_url: apiUrl,
        state_dir: join(work, "state"),
      }),
      { mode: 0o600 },
    );
    const direct = await connect(process.execPath, [FAKE_GMAIL], baseEnv);
    clients.push(direct);
    const guarded = await connect(
      process.execPath,
      [GATEWAY_MAIN, "--config", config],
      baseEnv,
    );
    clients.push(guarded);

    /** Undefined if the answer has these words, or else the answer. */
    const expect = (words: string, { content, isError }: CallToolResult) => {
      const text = JSON.stringify(content);
      return !isError && text.includes(words) ? undefined : text;
    };
    // Each call has other params: the same call twice is one action.
    let n = 0;
    const read = (client: Client, name: string) => async () =>
      expect(
        "invoices",
        await client.callTool({ name, arguments: { max_results: (n += 1) } }),
      );
    const send = async () =>
      expect(
        "Not run yet",
        await guarded.callTool({
          name: "gmail__send_email",
          arguments: {
            to: `user${(n += 1)}@example.com`,
            subject: "Hello",
            body: "See you at ten.",
          },
        }),
      );

    // Warm up: the first calls load code and open connections.
    await measure("", 10, 50, read(direct, "read_inbox"));
    await measure("", 10, 50, read(guarded, "gmail__read_inbox"));
    const rows: Row[] = [];
    for (const k of atOnce)
      rows.push(
        await measure("read, direct", k, calls, read(direct, "read_inbox")),
      );
    for (const k of atOnce)
      rows.push(
        await measure(
          "read, allowed",
          k,
          calls,
          read(guarded, "gmail__read_inbox"),
        ),
      );
    for (const k of atOnce)
      rows.push(await measure("send, held", k, calls, send));

    // The same with a database that is in use for years.
    await stack.sql(oldActions(old));
    rows.push(
      await measure(
        "read, allowed, old database",
        1,
        calls,
        read(guarded, "gmail__read_inbox"),
      ),
      await measure("send, held, old database", 1, calls, send),
    );

    const token = signServiceToken(
      readKeyFile("approver", join(keys, "approver.key")),
      "approver",
      Date.now(),
      requestBinding("GET", "/audit/verify"),
    );
    const sent = performance.now();
    const res = await fetch(`${apiUrl}/audit/verify`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const audit = AuditVerifySchema.parse(await res.json());
    return { rows, audit, verify_ms: performance.now() - sent };
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    await stack.stop();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { rows, audit, verify_ms } = await loadTest();
  const ms = (value: number) => value.toFixed(1);
  console.log(
    [
      `${cpus()[0]?.model}, ${cpus().length} threads, Node.js ${process.version}`,
      "",
      "| Call | At once | p50 ms | p95 ms | p99 ms | Slowest ms | Calls a second |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...rows.map(
        (r) =>
          `| ${r.call} | ${r.at_once} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.p99)} | ${ms(r.max)} | ${r.per_second.toFixed(0)} |`,
      ),
      "",
      `${rows.reduce((sum, r) => sum + r.calls, 0)} calls, ${rows.reduce((sum, r) => sum + r.wrong.length, 0)} wrong answers. ${audit.events} audit events, ${audit.valid ? "chain verified" : "chain BROKEN"} in ${ms(verify_ms)} ms.`,
    ].join("\n"),
  );
  process.exit(audit.valid && rows.every((r) => r.wrong.length === 0) ? 0 : 1);
}
