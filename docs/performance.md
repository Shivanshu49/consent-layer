# Performance

`pnpm load-test` measures what Consent Layer adds to a tool call. It starts PostgreSQL, Redis, the API, the gateway and a tool server that answers at once. All of them run on one computer, with throwaway keys and data.

Run it after `pnpm build`. It needs Docker or Podman, and takes about 90 seconds.

## Results

These are the numbers of one run on 2026-12-27, on a laptop with other programs open. Your numbers will be different.

- Processor: Intel Core Ultra 5 225H, 14 threads
- Software: Node.js 24.21.0, PostgreSQL 16 and Redis 7 in Podman 6.2.1
- Calls: 300 for each row

| Call                        | At once | p50 ms | p95 ms | p99 ms | Slowest ms | Calls a second |
| --------------------------- | ------: | -----: | -----: | -----: | ---------: | -------------: |
| read, direct                |       1 |    0.4 |    0.9 |    2.1 |        3.8 |           2138 |
| read, direct                |      10 |    0.9 |    2.8 |    3.6 |        3.7 |           9565 |
| read, direct                |      50 |    1.5 |    6.3 |    6.3 |        6.3 |          22073 |
| read, allowed               |       1 |   33.6 |   49.3 |  147.4 |      195.6 |             27 |
| read, allowed               |      10 |  240.3 |  306.5 |  330.2 |      392.5 |             41 |
| read, allowed               |      50 | 1160.7 | 1348.2 | 1397.0 |     1410.9 |             41 |
| send, held                  |       1 |   29.3 |   40.5 |   48.7 |       54.7 |             33 |
| send, held                  |      10 |  187.6 |  215.6 |  234.4 |      263.7 |             52 |
| send, held                  |      50 | 1079.2 | 2284.5 | 2330.9 |     2340.5 |             39 |
| read, allowed, old database |       1 |   26.4 |   39.3 |  166.0 |      212.6 |             33 |
| send, held, old database    |       1 |   38.0 |   75.5 |   95.1 |      114.7 |             23 |

- "Direct" is the same tool server without Consent Layer.
- "Allowed" calls run at once. "Held" calls wait for your approval, so the time is the time until the agent knows that.
- p50 is the time that half of the calls need at most. p95 and p99 are the same for 95% and 99% of the calls.
- "Old database" has 100,000 finished actions from the last year.

All 3,300 calls got the right answer, and the audit log was complete.

## What the numbers say

- One call at a time gets about 30 ms slower. A model needs seconds for each step, so you do not see that.
- Consent Layer decides about 40 calls a second on this computer. The API makes one decision after the other, because two calls at the same moment must not both fit under one limit.
- The API accepts 600 calls a minute from each gateway (`PROPOSALS_PER_MIN`). That is a quarter of what it can do here. The load test raises this limit.
- Each decision waits until PostgreSQL has it on the disk. This is most of the time that one call needs, and it stays: the audit log must not lose a decision.
- Old actions do not make a decision clearly slower.
- If other programs use all of the processor, a few calls can get "checks are busy". The checks of paths and commands have a time limit. A read that they did not check is refused, and any other call asks you.

## What it does not measure

- More than one gateway, or a slow network
- The approvals app and the phone
- A full audit log: the 100,000 old actions have no audit events

The integration tests run a small version (`examples/injection-demo/src/load.int.test.ts`). It checks the answers and the audit log, not the times. It runs after the other integration tests and not beside them, because it needs a processor that is not busy.
