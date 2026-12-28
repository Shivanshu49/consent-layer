import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { canonicalJson } from "./canonical-json.js";
import { derivedKey } from "./secrets.js";

/** A request names 16 random bytes here, and the API proves its answer over them. */
export const NONCE_HEADER = "x-consent-nonce";
export const REPLY_HEADER = "x-consent-reply";

export interface ProvenRequest {
  nonce: string;
  method: string;
  /** With its query. */
  path: string;
  /** bodyHash of the bytes as they are sent. */
  body: string | null;
}

/** null: there is no body, or the API did not read it. */
export const bodyHash = (body: string | Uint8Array | undefined) =>
  body === undefined ? null : createHash("sha256").update(body).digest("hex");

/**
 * What shows that the API with your service.key gave this answer to this very request. Without it,
 * any program that takes the API's port while it is down could answer "ALLOW", or tell you in the
 * terminal that everything is stopped.
 */
export const replyProof = (
  secret: Buffer,
  { nonce, method, path, body }: ProvenRequest,
  status: number,
  reply: string | Uint8Array,
): string =>
  createHmac("sha256", derivedKey(secret, "reply/v1"))
    .update(
      canonicalJson({
        nonce: nonce.slice(0, 64),
        method: method.toUpperCase(),
        path,
        body,
        status,
        reply: bodyHash(reply),
      }),
    )
    .digest("base64url");

/** Another program answers on the API's port, or an API that is older or has another key. */
export class UnprovenReplyError extends Error {
  override name = "UnprovenReplyError";
  constructor() {
    super(
      "The answer does not come from your Consent Layer API. If you updated it or changed service.key, restart it. If not, find out which program uses its port.",
    );
  }
}

export interface ApiReply {
  status: number;
  ok: boolean;
  /** undefined if it is not JSON. */
  json: unknown;
}

/** Sends one request to the API and takes only an answer with its proof. Follows no redirect. */
export async function fetchProven(
  secret: Buffer,
  url: string | URL,
  {
    method,
    headers = {},
    body,
    signal,
  }: {
    method: "GET" | "POST";
    headers?: Record<string, string>;
    body?: unknown;
    signal?: AbortSignal;
  },
): Promise<ApiReply> {
  const { href, pathname, search } = new URL(url);
  const text = body === undefined ? undefined : JSON.stringify(body);
  const request: ProvenRequest = {
    nonce: randomBytes(16).toString("base64url"),
    method,
    path: pathname + search,
    body: bodyHash(text),
  };
  const res = await fetch(href, {
    method,
    redirect: "manual",
    headers: {
      ...headers,
      [NONCE_HEADER]: request.nonce,
      ...(text === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(text === undefined ? {} : { body: text }),
    ...(signal ? { signal } : {}),
  });
  const reply = Buffer.from(await res.arrayBuffer());
  const given = Buffer.from(res.headers.get(REPLY_HEADER) ?? "", "base64url");
  const proves = (body: string | null) => {
    const proof = replyProof(secret, { ...request, body }, res.status, reply);
    const expected = Buffer.from(proof, "base64url");
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  // It refuses a body that is too large before it reads it.
  if (!proves(request.body) && !(res.status >= 400 && proves(null)))
    throw new UnprovenReplyError();
  let json: unknown;
  try {
    json = JSON.parse(reply.toString("utf8"));
  } catch {
    // No body, or no JSON.
  }
  return { status: res.status, ok: res.ok, json };
}
