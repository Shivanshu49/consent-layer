import { chatFile, readSecretFile } from "@consent-layer/core";
import { existsSync } from "node:fs";
import { z } from "zod";

/** As text: a Discord id is too long for a JSON number. */
const Digits = z.string().regex(/^\d{1,20}$/);

/** `chat.json` in the key directory: your bots, and who you are there. */
const ChatConfigSchema = z.strictObject({
  telegram: z
    .strictObject({ token: z.string().regex(/^\d+:[\w-]{30,}$/), user: Digits })
    .optional(),
  slack: z
    .strictObject({
      bot_token: z.string().regex(/^xoxb-[\w-]+$/),
      app_token: z.string().regex(/^xapp-[\w-]+$/),
      user: z.string().regex(/^[UW][A-Z0-9]{5,20}$/),
    })
    .optional(),
  discord: z
    .strictObject({ token: z.string().regex(/^[\w.-]{30,200}$/), user: Digits })
    .optional(),
});
export type ChatConfig = z.infer<typeof ChatConfigSchema>;

/** Undefined if you have no such file. An error names the wrong fields, never what is in them. */
export function loadChat(
  env: NodeJS.ProcessEnv = process.env,
  home?: string,
): ChatConfig | undefined {
  const file = chatFile(env, home);
  if (!existsSync(file)) return undefined;
  const text = readSecretFile("chat.json", file);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // Its own message quotes the text.
    throw new Error("chat.json is not JSON (docs/chat.md)");
  }
  const parsed = ChatConfigSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  const wrong = parsed.error.issues.map((issue) =>
    issue.code === "unrecognized_keys"
      ? `${issue.path.join(".") || "the file"} has a field that does not belong there`
      : issue.path.join(".") || "the file",
  );
  throw new Error(
    `chat.json is not right: ${[...new Set(wrong)].join(", ")} (docs/chat.md)`,
  );
}
