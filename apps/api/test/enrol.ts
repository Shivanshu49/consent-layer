import { expect } from "vitest";
import { enroll } from "../src/enroll.js";
import { Browser, codeOf } from "./browser.js";
import type { TestApi } from "./harness.js";
import { SoftAuthenticator } from "./webauthn.js";

/**
 * Enrols `key` the way the user does: the CLI's link, the passkey made in the browser, "yes" in
 * the terminal (activate), then sign in. Returns the signed-in browser.
 */
export async function signedInBrowser(
  t: TestApi,
  key = new SoftAuthenticator(),
) {
  const browser = new Browser(t.base);
  const { id, url } = await enroll({
    apiUrl: t.base,
    approverSecret: t.env.approverSecret,
  });
  expect((await browser.register(key, codeOf(url))).status).toBe(200);
  expect((await t.user("POST", `/enrollments/${id}/activate`)).status).toBe(
    200,
  );
  expect((await browser.signIn(key)).status).toBe(200);
  return { browser, key, enrollment: id, url };
}
