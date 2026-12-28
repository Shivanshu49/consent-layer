import type { IncomingMessage, ServerResponse } from "node:http";
import {
  NONCE_HEADER,
  REPLY_HEADER,
  bodyHash,
  replyProof,
} from "@consent-layer/core";

/** Makes a test's own API prove its answers, as the real one does. Set `statusCode`, then `end`. */
export function proves(
  secret: Buffer,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const read: Buffer[] = [];
  req.on("data", (d: Buffer) => read.push(d));
  const end = res.end.bind(res);
  res.end = ((reply = "") => {
    const proof = replyProof(
      secret,
      {
        nonce: String(req.headers[NONCE_HEADER]),
        method: req.method!,
        path: req.url!,
        body: read.length ? bodyHash(Buffer.concat(read)) : null,
      },
      res.statusCode,
      reply as string,
    );
    return end(res.setHeader(REPLY_HEADER, proof) && reply);
  }) as typeof res.end;
}

/** The same for a test that replaces `fetch`: an answer as the API with this key gives it. */
export function provenResponse(
  secret: Buffer,
  url: string | URL,
  init: RequestInit | undefined,
  json: unknown,
  status = 200,
): Response {
  const { pathname, search } = new URL(url);
  const reply = JSON.stringify(json);
  const proof = replyProof(
    secret,
    {
      nonce: new Headers(init?.headers).get(NONCE_HEADER) ?? "",
      method: init?.method ?? "GET",
      path: pathname + search,
      body: bodyHash(init?.body as string | undefined),
    },
    status,
    reply,
  );
  return new Response(reply, { status, headers: { [REPLY_HEADER]: proof } });
}
