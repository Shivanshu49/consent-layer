import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

/**
 * Characters SASLprep (RFC 4013) removes or turns into a space, and NFKC does not. pg applies
 * SASLprep to the password when it logs in, so a verifier made without it would never match.
 */
export const SASLPREP_ONLY =
  /\u00AD|\u034F|\u1680|\u1806|[\u180B-\u180D]|[\u200B-\u200D]|\u2060|[\uFE00-\uFE0F]|\uFEFF/;

/**
 * What Postgres stores for a password (RFC 5803), worked out here as psql's `\password` does. So
 * the plaintext never reaches Postgres or its log. The verifier can reach the log: Postgres quotes
 * a statement that fails. Nobody can log in with it, but guesses can be checked against it.
 */
export function scramVerifier(password: string): string {
  const hmac = (key: Buffer, text: string) =>
    createHmac("sha256", key).update(text).digest();
  const salt = randomBytes(16);
  const iterations = 4096;
  const salted = pbkdf2Sync(
    password.normalize("NFKC"),
    salt,
    iterations,
    32,
    "sha256",
  );
  const stored = createHash("sha256")
    .update(hmac(salted, "Client Key"))
    .digest("base64");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${stored}:${hmac(salted, "Server Key").toString("base64")}`;
}
