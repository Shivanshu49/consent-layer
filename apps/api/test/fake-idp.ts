import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const newKey = () => generateKeyPairSync("rsa", { modulusLength: 2048 });

export const CLIENT = { client_id: "consent", client_secret: "s3cr3t-client" };

/**
 * An OpenID Connect provider that can lie. `person` is who signs in there. `twist` changes the ID
 * token's claims, and `forge` replaces the whole token. It checks PKCE and the client's secret.
 */
export async function fakeIdp() {
  const { privateKey, publicKey } = newKey();
  const stranger = newKey().privateKey;
  const codes = new Map<string, { nonce: string | null; challenge: string }>();
  const state = {
    person: {} as Record<string, unknown>,
    twist: {} as Record<string, unknown>,
    forge: undefined as "none" | "hmac" | "stranger" | "missing" | undefined,
    down: false,
    /** What the token endpoint got wrong from us. */
    refused: 0,
  };
  const token = (claims: Record<string, unknown>) => {
    const by = (alg: string, signed: (text: string) => string) => {
      const text = `${encode({ alg, kid: "1" })}.${encode(claims)}`;
      return `${text}.${signed(text)}`;
    };
    const rsa = (key: typeof privateKey) => (text: string) =>
      sign("sha256", Buffer.from(text), key).toString("base64url");
    if (state.forge === "none") return by("none", () => "");
    if (state.forge === "hmac")
      return by("HS256", (text) =>
        createHmac("sha256", CLIENT.client_secret)
          .update(text)
          .digest("base64url"),
      );
    return by("RS256", rsa(state.forge === "stranger" ? stranger : privateKey));
  };
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (state.down) return reply(500, {});
      if (req.url === "/.well-known/openid-configuration")
        return reply(200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
        });
      if (req.url === "/keys")
        return reply(200, {
          keys: [
            { ...publicKey.export({ format: "jwk" }), kid: "1", use: "sig" },
          ],
        });
      const form = new URLSearchParams(Buffer.concat(parts).toString());
      const known = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");
      if (
        !known ||
        known.challenge !== challenge ||
        form.get("client_secret") !== CLIENT.client_secret
      ) {
        state.refused++;
        return reply(400, { error: "invalid_grant" });
      }
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: issuer,
        aud: CLIENT.client_id,
        iat: now,
        exp: now + 300,
        nonce: known.nonce,
        ...state.person,
        ...state.twist,
      };
      return reply(200, {
        access_token: "access",
        token_type: "Bearer",
        ...(state.forge === "missing" ? {} : { id_token: token(claims) }),
      });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const issuer = `http://127.0.0.1:${port}`;
  return {
    state,
    config: { issuer, ...CLIENT, name: "Example Login" },
    /** The person signs in at the provider: what it sends the browser back with. */
    authorize(url: string): string {
      const asked = new URL(url);
      const code = randomBytes(8).toString("hex");
      codes.set(code, {
        nonce: asked.searchParams.get("nonce"),
        challenge: asked.searchParams.get("code_challenge") ?? "",
      });
      const back = new URL(asked.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", asked.searchParams.get("state") ?? "");
      return back.toString();
    },
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
