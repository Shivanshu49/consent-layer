import * as z from "zod/mini";

/** POST /enrollments/redeem, with a device key. */
export const Redeemed = z.object({
  handle: z.string(),
  expires_at: z.string(),
  pairing_token: z.string(),
});

/** The code in groups of 4, "7K3M 9QPD": the terminal reads it with or without the spaces. */
export const grouped = (code: string) =>
  code.replace(/-/g, "").replace(/(.{4})(?=.)/g, "$1 ");

/** "7K3M 9QPD" read out one character at a time. */
export const spelled = (code: string) =>
  code
    .split(" ")
    .map((group) => group.split("").join(" "))
    .join(", ");
