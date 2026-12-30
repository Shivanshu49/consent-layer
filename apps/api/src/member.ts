import { Ulid } from "@consent-layer/core";
import { z } from "zod";
import type { approverClient } from "./approver-client.js";

const PersonSchema = z.object({
  /** `owner`, or a member's id. */
  id: z.union([z.literal("owner"), Ulid]),
  name: z.string(),
  email: z.string().nullable(),
  role: z.enum(["owner", "admin", "approver", "auditor"]),
  phone: z.boolean(),
  removed_at: z.string().nullable(),
});
export type Person = z.infer<typeof PersonSchema>;
const TeamSchema = z.object({
  name: z.string().nullable(),
  people: z.array(PersonSchema),
});

type Call = ReturnType<typeof approverClient>;

const everybody = async (call: Call) =>
  TeamSchema.parse(await call("GET", "/team"));

/** The team as it is now: whoever left is not in it. */
export async function readTeam(call: Call) {
  const { name, people } = await everybody(call);
  return { name, people: people.filter((it) => !it.removed_at) };
}

/** The person with exactly this address. */
export async function memberByEmail(
  call: Call,
  email: string,
): Promise<Person | undefined> {
  const { people } = await readTeam(call);
  return people.find((it) => it.email === email.toLowerCase());
}

/** Those who left and had exactly this address: it can have been in the team more than once. */
export async function leftByEmail(
  call: Call,
  email: string,
): Promise<Person[]> {
  const { people } = await everybody(call);
  return people.filter(
    (it) => it.removed_at && it.email === email.toLowerCase(),
  );
}

export const NOBODY = "Nobody in the team has the address";
