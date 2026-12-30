import { createHash } from "node:crypto";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { and, eq, isNull, ne, or } from "drizzle-orm";
import * as oidc from "openid-client";
import { z } from "zod";
import type { AuditLog } from "./audit.js";
import { openParams, sealParams } from "./crypto.js";
import { type Db, members } from "./db.js";
import type { SsoConfig } from "./sso-config.js";

/** How long you can take at your provider. */
const STARTED_MS = 10 * 60_000;
/** Its addresses and keys can change. */
const DISCOVERY_MS = 60 * 60_000;
const SEAL = "sso-sign-in";
const COOKIE = "sso";

const Started = z.strictObject({
  state: z.string(),
  nonce: z.string(),
  verifier: z.string(),
  until: z.number(),
});
/** What we read of an ID token, once its signature, issuer, client, nonce and time are checked. */
const Claims = z.object({
  sub: z.string().min(1),
  // Checked before it gets small letters: "K" (a Kelvin sign) would become a "k".
  email: z.email().max(254).toLowerCase(),
  // A provider lets people type an address. Only one that it checked says who they are.
  email_verified: z.literal(true),
});

export interface SsoOptions {
  /** Tests only: a provider at an http:// address. */
  insecure?: boolean;
}

/**
 * Sign-in with the login of your organisation (OpenID Connect, code flow with PKCE). It opens the
 * same session as a desktop passkey: it shows and stops, and approves nothing. Only a person whom
 * the owner added gets one. What a sign-in has begun is in a sealed cookie, so it ends in the
 * browser where it began, and we store nothing for it.
 */
export class Sso {
  private found: { config: oidc.Configuration; until: number } | undefined;
  private readonly redirectUri: string;

  constructor(
    private readonly db: Db,
    private readonly audit: AuditLog,
    private readonly provider: SsoConfig,
    private readonly dataKey: Buffer,
    private readonly webOrigin: string,
    private readonly now: () => number = Date.now,
    private readonly options: SsoOptions = {},
  ) {
    this.redirectUri = `${webOrigin}/api/auth/sso/callback`;
  }

  get name(): string {
    return this.provider.name;
  }

  page(path: "/" | "/sign-in?sso=failed" | "/sign-in?sso=unknown"): string {
    return `${this.webOrigin}${path}`;
  }

  private async config(): Promise<oidc.Configuration> {
    if (this.found && this.found.until > this.now()) return this.found.config;
    const { issuer, client_id, client_secret } = this.provider;
    const config = await oidc.discovery(
      new URL(issuer),
      client_id,
      client_secret,
      undefined,
      {
        timeout: 10,
        execute: [
          // Without it, the library trusts the connection and does not check the token's signature.
          oidc.enableNonRepudiationChecks,
          ...(this.options.insecure ? [oidc.allowInsecureRequests] : []),
        ],
      },
    );
    this.found = { config, until: this.now() + DISCOVERY_MS };
    return config;
  }

  /** The provider's page for this sign-in, and the cookie that belongs to it. */
  async start(): Promise<{ url: string; cookie: string }> {
    const config = await this.config();
    const verifier = oidc.randomPKCECodeVerifier();
    const [state, nonce] = [oidc.randomState(), oidc.randomNonce()];
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: this.redirectUri,
      scope: "openid email",
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
      state,
      nonce,
    });
    const { paramsNonce, paramsCiphertext } = sealParams(this.dataKey, SEAL, {
      ...{ state, nonce, verifier },
      until: this.now() + STARTED_MS,
    });
    return {
      url: url.toString(),
      cookie: Buffer.concat([paramsNonce, paramsCiphertext]).toString(
        "base64url",
      ),
    };
  }

  /** Who signed in, or undefined if it is nobody in the team. Throws if the answer is not right. */
  async finish(cookie: string, search: string): Promise<string | undefined> {
    const sealed = Buffer.from(cookie, "base64url");
    const begun = Started.parse(
      openParams(this.dataKey, SEAL, {
        paramsNonce: sealed.subarray(0, 12),
        paramsCiphertext: sealed.subarray(12),
        keyVersion: 1,
      }),
    );
    if (begun.until <= this.now()) throw new Error("too late");
    const back = new URL(this.redirectUri);
    back.search = search;
    const tokens = await oidc.authorizationCodeGrant(
      await this.config(),
      back,
      {
        expectedState: begun.state,
        expectedNonce: begun.nonce,
        pkceCodeVerifier: begun.verifier,
        idTokenExpected: true,
      },
    );
    const claims = tokens.claims();
    if (!claims) throw new Error("no ID token");
    return this.person(claims);
  }

  /**
   * The first sign-in finds the person by their address. From then on only that account of the
   * provider is theirs, because a provider can give an address to somebody else later.
   */
  private async person(claims: oidc.IDToken): Promise<string | undefined> {
    const ssoIssuer = this.provider.issuer;
    const ssoSubject = createHash("sha256").update(claims.sub).digest("hex");
    return this.db.transaction(async (tx) => {
      const [known] = await tx
        .select({ id: members.id })
        .from(members)
        .where(
          and(
            eq(members.ssoIssuer, ssoIssuer),
            eq(members.ssoSubject, ssoSubject),
            isNull(members.removedAt),
          ),
        );
      if (known) return known.id;
      const { data } = Claims.safeParse(claims);
      if (!data) return undefined;
      const [linked] = await tx
        .update(members)
        .set({ ssoIssuer, ssoSubject })
        .where(
          and(
            eq(members.email, data.email),
            isNull(members.removedAt),
            // Another provider in sso.json: the owner chose it, so accounts are found again.
            or(isNull(members.ssoIssuer), ne(members.ssoIssuer, ssoIssuer)),
          ),
        )
        .returning({ id: members.id });
      if (!linked) return undefined;
      await this.audit.append(tx, [
        {
          event_type: "team.sso_linked",
          actor: "user",
          payload: { member: linked.id, person: linked.id },
        },
      ]);
      return linked.id;
    });
  }
}

/** In Better Auth, so that it makes the session and its cookie. */
export const ssoPlugin = (
  sso: Sso | undefined,
  failed: (reason: string) => void,
) => {
  const configured = () => {
    if (!sso) throw new APIError("NOT_FOUND", { message: "Not found" });
    return sso;
  };
  return {
    id: "consent-sso",
    endpoints: {
      ssoName: createAuthEndpoint("/sso", { method: "GET" }, async (ctx) =>
        ctx.json({ name: sso?.name ?? null }),
      ),
      ssoStart: createAuthEndpoint(
        "/sso/start",
        { method: "POST" },
        async (ctx) => {
          const provider = configured();
          const { url, cookie } = await provider.start().catch((err: Error) => {
            failed(err.name);
            throw new APIError("SERVICE_UNAVAILABLE", {
              message: `${provider.name} does not answer. Try again, or use your passkey.`,
            });
          });
          const it = ctx.context.createAuthCookie(COOKIE, {
            maxAge: STARTED_MS / 1000,
          });
          ctx.setCookie(it.name, cookie, it.attributes);
          return ctx.json({ url });
        },
      ),
      ssoCallback: createAuthEndpoint(
        "/sso/callback",
        { method: "GET" },
        async (ctx) => {
          const provider = configured();
          const it = ctx.context.createAuthCookie(COOKIE);
          const cookie = ctx.getCookie(it.name) ?? "";
          ctx.setCookie(it.name, "", { ...it.attributes, maxAge: 0 });
          let person: string | undefined;
          try {
            const { search } = new URL(ctx.request?.url ?? "");
            person = await provider.finish(cookie, search);
          } catch (err) {
            failed((err as Error).name);
            throw ctx.redirect(provider.page("/sign-in?sso=failed"));
          }
          const user =
            person && (await ctx.context.internalAdapter.findUserById(person));
          if (!user) {
            failed("unknown person");
            throw ctx.redirect(provider.page("/sign-in?sso=unknown"));
          }
          const session = await ctx.context.internalAdapter.createSession(
            user.id,
          );
          await setSessionCookie(ctx, { session, user });
          throw ctx.redirect(provider.page("/"));
        },
      ),
    },
  };
};
