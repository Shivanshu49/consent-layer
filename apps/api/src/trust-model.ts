import { lstatSync } from "node:fs";
import { request } from "node:http";
import { TRUST_MODEL_SURE, TRUST_MODEL_UNCERTAINTY } from "@consent-layer/core";
import { z } from "zod";
import type { ActionRow } from "./db.js";

const Answer = z.strictObject({
  p_approve: z.number().min(0).max(1),
  uncertainty: z.number().nonnegative(),
});
const TIMEOUT_MS = 500;
const MAX_ANSWER = 1000;

/** What the history needs of an action that you decided. */
export type Decided = Pick<
  ActionRow,
  "agent" | "server" | "tool" | "provenance" | "createdAt" | "approvedAt"
> & { trustKey: string | null; trustWideKey: string | null };

const same = (a: Decided, b: Decided, what: "agent" | "server" | "tool") =>
  a[what] === b[what];

/**
 * Your last decisions (oldest first) and the call to judge, as numbers and flags: the model never
 * gets an address, a name or a text. All of them are calls with risk 2 that asked for the risk only.
 */
export function modelInput(decided: Decided[], call: Decided) {
  const known = new Map<string, number>();
  const last: boolean[] = [];
  const describe = (it: Decided) => ({
    same_tool: same(it, call, "server") && same(it, call, "tool"),
    same_agent: same(it, call, "agent"),
    risk: 2,
    provenance: it.provenance,
    known_target: Math.min(known.get(it.trustKey ?? "") ?? 0, 1000),
    own_domain: it.trustWideKey !== null,
    hour: it.createdAt.getHours(),
    recent_approval_rate: last.length
      ? last.filter(Boolean).length / last.length
      : null,
  });
  const history = decided.map((it) => {
    const approved = it.approvedAt !== null;
    const row = { ...describe(it), approved };
    if (approved && it.trustKey)
      known.set(it.trustKey, (known.get(it.trustKey) ?? 0) + 1);
    last.push(approved);
    if (last.length > 10) last.shift();
    return row;
  });
  return { history, call: describe(call) };
}

/**
 * Asks the trust model (apps/trust-ml) on its socket. Returns how sure it is that you would approve,
 * in percent, or undefined: not sure enough, not running, too slow, or an answer that we do not
 * expect. Then the call asks you.
 */
export async function askModel(
  socketPath: string,
  input: ReturnType<typeof modelInput>,
  timeoutMs = TIMEOUT_MS,
): Promise<number | undefined> {
  try {
    // Another user cannot make a socket that is yours, also if the directory is open by mistake.
    const { uid, mode } = lstatSync(socketPath);
    if (uid !== process.getuid?.() || mode & 0o077) return undefined;
    const text = await new Promise<string>((resolve, reject) => {
      const body = JSON.stringify(input);
      const req = request(
        {
          ...{ socketPath, path: "/predict", method: "POST" },
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
          // For the whole answer, not only for silence.
          signal: AbortSignal.timeout(timeoutMs),
        },
        (res) => {
          let said = "";
          res.setEncoding("utf8");
          res.on("data", (part: string) => {
            said += part;
            if (said.length > MAX_ANSWER)
              req.destroy(new Error("the answer is too long"));
          });
          res.on("error", reject);
          res.on("end", () =>
            res.statusCode === 200
              ? resolve(said)
              : reject(new Error(`status ${res.statusCode}`)),
          );
        },
      );
      req.on("error", reject);
      // Whatever else ends it, such as "101 Switching Protocols". After an answer this does nothing.
      req.on("close", () => reject(new Error("closed")));
      req.end(body);
    });
    const { p_approve, uncertainty } = Answer.parse(JSON.parse(text));
    return p_approve > TRUST_MODEL_SURE && uncertainty < TRUST_MODEL_UNCERTAINTY
      ? Math.floor(p_approve * 100)
      : undefined;
  } catch {
    return undefined;
  }
}
