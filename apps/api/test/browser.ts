import { request } from "node:http";
import { WEB_ORIGIN } from "./harness.js";
import {
  type AuthenticationOptions,
  type RegistrationOptions,
  SoftAuthenticator,
} from "./webauthn.js";

export interface BrowserReply {
  status: number;
  body: unknown;
}

/**
 * The approvals app as the API sees it: same-origin fetches that keep cookies. With `fetchSite`
 * null it is any other client (curl, a script): no `Sec-Fetch-Site`, just the headers it chose.
 */
export class Browser {
  readonly cookies = new Map<string, string>();
  /** The raw Set-Cookie lines of the last response, to check their attributes. */
  setCookies: string[] = [];
  /** Where the last response sends the browser. */
  location: string | null = null;

  constructor(
    private readonly base: string,
    readonly origin = WEB_ORIGIN,
    private readonly fetchSite: string | null = "same-origin",
  ) {}

  async fetch(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    {
      csrf = true,
      headers = {},
    }: { csrf?: boolean; headers?: Record<string, string> } = {},
  ): Promise<BrowserReply> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      redirect: "manual",
      headers: {
        origin: this.origin,
        ...(this.fetchSite === null
          ? {}
          : { "sec-fetch-site": this.fetchSite }),
        ...(this.cookies.size
          ? {
              cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
            }
          : {}),
        ...(csrf ? { "x-consent-csrf": "1" } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    this.setCookies = res.headers.getSetCookie();
    this.location = res.headers.get("location");
    for (const line of this.setCookies) {
      const [pair = ""] = line.split(";");
      const eq = pair.indexOf("=");
      const [name, value] = [pair.slice(0, eq), pair.slice(eq + 1)];
      if (!value || /max-age=0/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, body: parsed };
  }

  /**
   * Adds a passkey with an enrolment code, as the enrolment page does: the code is traded for a
   * handle, and the ceremony carries the handle. `raw` puts `code` in the ceremony as it is (to
   * test refusals, or to pass a handle already traded for). No code: no context at all.
   */
  async register(
    authenticator: SoftAuthenticator,
    code?: string,
    {
      raw = false,
      createSession = false,
    }: { raw?: boolean; createSession?: boolean } = {},
  ) {
    let context = code;
    if (code !== undefined && !raw) {
      const opened = await this.fetch("POST", "/enrollments/redeem", { code });
      if (opened.status !== 200) return opened;
      context = (opened.body as { handle: string }).handle;
    }
    const options = await this.fetch(
      "GET",
      `/auth/passkey/generate-register-options${context === undefined ? "" : `?context=${encodeURIComponent(context)}`}`,
    );
    if (options.status !== 200) return options;
    return this.fetch("POST", "/auth/passkey/verify-registration", {
      response: authenticator.register(
        options.body as RegistrationOptions,
        this.origin,
      ),
      ...(createSession ? { createSession } : {}),
    });
  }

  async signIn(authenticator: SoftAuthenticator) {
    const options = await this.fetch(
      "GET",
      "/auth/passkey/generate-authenticate-options",
    );
    if (options.status !== 200) return options;
    return this.fetch("POST", "/auth/passkey/verify-authentication", {
      response: authenticator.assert(
        options.body as AuthenticationOptions,
        this.origin,
      ),
    });
  }
}

/** A raw request with a chosen Host header (fetch will not send one). */
export function withHost(
  base: string,
  path: string,
  host: string,
): Promise<number> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request(
      { host: url.hostname, port: url.port, path, headers: { host } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

export const codeOf = (url: string) => url.slice(url.indexOf("#") + 1);
