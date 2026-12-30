import { existsSync } from "node:fs";
import { readSecretFile } from "@consent-layer/core";
import { z } from "zod";

/** A name that every display shows as it is. */
export const ShownName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(
    /^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+$/u,
    "has characters that nobody can see",
  );

/**
 * A JSON file of yours in the key directory. Undefined if you have no such file. An error names the
 * wrong fields, never what is in them.
 */
export function loadKeyFile<T>(
  name: string,
  file: string,
  schema: z.ZodType<T>,
  docs: string,
): T | undefined {
  if (!existsSync(file)) return undefined;
  const text = readSecretFile(name, file);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // Its own message quotes the text.
    throw new Error(`${name} is not JSON (docs/${docs})`);
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return parsed.data;
  const wrong = parsed.error.issues.map((issue) =>
    issue.code === "unrecognized_keys"
      ? `${issue.path.join(".") || "the file"} has a field that does not belong there`
      : issue.path.join(".") || "the file",
  );
  throw new Error(
    `${name} is not right: ${[...new Set(wrong)].join(", ")} (docs/${docs})`,
  );
}
