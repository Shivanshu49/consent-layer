import { chatFile } from "@consent-layer/core";
import { z } from "zod";
import { loadKeyFile } from "./key-file.js";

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

export const loadChat = (
  env: NodeJS.ProcessEnv = process.env,
  home?: string,
): ChatConfig | undefined =>
  loadKeyFile("chat.json", chatFile(env, home), ChatConfigSchema, "chat.md");
