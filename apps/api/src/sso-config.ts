import { ssoFile } from "@consent-layer/core";
import { z } from "zod";
import { ShownName, loadKeyFile } from "./key-file.js";

const isIssuer = (text: string) => {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  return (
    url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
};

/** `sso.json` in the key directory: the login of your organisation (OpenID Connect). */
const SsoConfigSchema = z.strictObject({
  issuer: z.string().max(500).refine(isIssuer),
  client_id: z.string().min(1).max(500),
  client_secret: z.string().min(1).max(2000),
  /** For the button: "Sign in with …". */
  name: ShownName,
});
export type SsoConfig = z.infer<typeof SsoConfigSchema>;

export const loadSso = (
  env: NodeJS.ProcessEnv = process.env,
  home?: string,
): SsoConfig | undefined =>
  loadKeyFile("sso.json", ssoFile(env, home), SsoConfigSchema, "teams.md");
