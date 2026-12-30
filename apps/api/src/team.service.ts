import type { ApprovalsShown } from "@consent-layer/core";
import { ForbiddenException } from "@nestjs/common";
import {
  and,
  asc,
  count,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  sql,
} from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import type { AuditEntry, AuditLog } from "./audit.js";
import {
  type Db,
  OWNER_ID,
  actions,
  approvals,
  auditDetails,
  auditEvents,
  authPasskey,
  authSession,
  authUser,
  authVerification,
  enrollmentCodes,
  memberRole,
  members,
  organisation,
  pushSubscriptions,
} from "./db.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { ShownName } from "./key-file.js";
import type { LooseningOp, Via } from "./step-up.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type MemberRole = (typeof memberRole.enumValues)[number];
/** The owner has the approver key: every terminal command is theirs. */
export type Role = "owner" | MemberRole;

/** Active people, and a bound for the lists that show them. */
export const MAX_MEMBERS = 200;
export const OWNER_NAME = "Owner";
const START = "There is no team yet. Run the team start command first.";

const DAY_MS = 86_400_000;
/** What the overview counts, today included. */
const DAYS = 30;

const RoleName = z.enum(memberRole.enumValues);
export const StartSchema = z.strictObject({ name: ShownName });
export const AddSchema = z.strictObject({
  name: ShownName,
  email: z.email().max(254).toLowerCase(),
  role: RoleName,
});
export const RoleSchema = z.strictObject({ role: RoleName });

/** Who may say yes to an operation, besides the owner. */
const deciders = (op: LooseningOp): MemberRole[] =>
  op === "approve" ? ["admin", "approver"] : ["admin"];

/**
 * What a person's session may do, by their role. `op` is the loosening operation, if it is one, and
 * `device` says that the route needs a phone's proof. Every request passes here (TokenGuard).
 */
export function roleAllows(
  role: Role,
  req: { method: string; op?: LooseningOp | undefined; device: boolean },
): boolean {
  if (role === "owner") return true;
  if (role === "auditor") return req.method === "GET" && !req.device;
  return !req.op || deciders(req.op).includes(role);
}

/** The person's role now, or null if they are not in the team (any more). */
export async function roleOf(
  db: Db | Tx,
  userId: string,
): Promise<Role | null> {
  if (userId === OWNER_ID) return "owner";
  const [member] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.id, userId), isNull(members.removedAt)));
  return member?.role ?? null;
}

/** For the transaction of a decision: nobody changes the role or removes the person until it ends. */
export async function mayDecide(
  tx: Tx,
  userId: string,
  op: LooseningOp,
): Promise<boolean> {
  await tx
    .select({ id: members.id })
    .from(members)
    .where(eq(members.id, userId))
    .for("share");
  const role = await roleOf(tx, userId);
  return (
    role !== null && roleAllows(role, { method: "POST", op, device: true })
  );
}

/** Each person counts once for it. So `target` names all that they agreed to, and never changes. */
export interface Vote {
  op: "approve" | "confirm_revision" | "reject_revision";
  target: string;
}

/** Who said yes to each target, and may still say so. */
export async function votesFor(
  db: Db | Tx,
  op: Vote["op"],
  targets: readonly string[],
): Promise<Map<string, { id: string; name: string }[]>> {
  const found = new Map<string, { id: string; name: string }[]>();
  if (!targets.length) return found;
  const rows = await db
    .select({
      target: approvals.target,
      id: approvals.userId,
      name: members.name,
      role: members.role,
      removed: members.removedAt,
    })
    .from(approvals)
    .leftJoin(members, eq(members.id, approvals.userId))
    .where(and(eq(approvals.op, op), inArray(approvals.target, [...targets])))
    .orderBy(asc(approvals.createdAt), asc(approvals.userId));
  for (const { target, id, name, role, removed } of rows)
    if (id === OWNER_ID || (role && !removed && deciders(op).includes(role)))
      found.set(target, [
        ...(found.get(target) ?? []),
        { id, name: name ?? OWNER_NAME },
      ]);
  return found;
}

/**
 * Counts one person's yes. Undefined: enough people said it. Otherwise who did so far. The caller
 * holds a lock on the target, so two people at once are counted one after the other. A single user
 * writes and reads nothing here.
 */
export async function agree(
  tx: Tx,
  { op, target }: Vote,
  via: Via | undefined,
  needed: number,
  at: Date,
): Promise<ApprovalsShown | undefined> {
  const person = via?.person ?? OWNER_ID;
  if (person === OWNER_ID && needed <= 1) return undefined;
  // Locked, so that nobody is removed or gets another role while this counts.
  await tx
    .select({ id: members.id })
    .from(members)
    .where(isNull(members.removedAt))
    .for("share");
  const [added] = await tx
    .insert(approvals)
    .values({ op, target, userId: person, createdAt: at })
    .onConflictDoNothing()
    .returning({ id: approvals.userId });
  const voters = (await votesFor(tx, op, [target])).get(target) ?? [];
  if (!voters.some((it) => it.id === person))
    throw new ForbiddenException("Your role cannot decide this.");
  if (voters.length >= needed) return undefined;
  if (!added)
    throw new ConflictError(
      `You approved it already. It needs ${needed} people, and ${voters.length} approved it.`,
    );
  return { needed, by: voters.map((it) => it.name), you: true };
}

/** How many people can change the rules: the owner and the admins. */
export async function rulers(tx: Tx): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(members)
    .where(and(isNull(members.removedAt), eq(members.role, "admin")));
  return 1 + (row?.n ?? 0);
}

/** Whoever left before this moment (or only `id`) keeps only their id, which the audit log has. */
export async function erasePeople(
  tx: Tx,
  before: Date,
  id?: string,
): Promise<void> {
  const gone = await tx
    .update(members)
    .set({ name: "Erased", email: "", ssoIssuer: null, ssoSubject: null })
    .where(
      and(
        lt(members.removedAt, before),
        id === undefined ? undefined : eq(members.id, id),
      ),
    )
    .returning({ id: members.id });
  if (gone.length)
    await tx
      .update(authUser)
      .set({ name: "Erased" })
      .where(
        inArray(
          authUser.id,
          gone.map((it) => it.id),
        ),
      );
}

/** The people who share this installation. Only the terminal changes them. */
export class Team {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditLog,
    private readonly now: () => number = Date.now,
  ) {}

  private async record(
    tx: Tx,
    event: string,
    member: string | undefined,
    {
      details,
      ...payload
    }: Record<string, unknown> & Pick<AuditEntry, "details">,
    via?: Via,
  ) {
    await this.audit.append(tx, [
      {
        event_type: event,
        actor: "user",
        payload: { ...(member ? { member } : {}), ...payload, ...via },
        // A name and an address: erasable, unlike the chain.
        ...(details ? { details } : {}),
      },
    ]);
  }

  async start(name: string, via?: Via): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [made] = await tx
        .insert(organisation)
        .values({ id: 1, name, createdAt: new Date(this.now()) })
        .onConflictDoNothing()
        .returning();
      if (!made) throw new ConflictError("There is a team already.");
      await this.record(
        tx,
        "team.started",
        undefined,
        { details: { name } },
        via,
      );
    });
  }

  /** Everybody, also who left: the timeline and the exports name them. */
  /** Who was asked how often in the last 30 days (in UTC), and what each person decided. */
  async overview() {
    const today = Math.floor(this.now() / DAY_MS);
    const dayOf = (day: number) => new Date(day * DAY_MS);
    const since = dayOf(today - DAYS + 1);
    const day = sql<string>`to_char(${actions.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;
    const asked = await this.db
      .select({ day, count: count() })
      .from(actions)
      .where(and(gte(actions.createdAt, since), eq(actions.decision, "ASK")))
      .groupBy(day);
    const denied = sql`${auditEvents.eventType} = 'action.denied'`;
    // Without a person in it, the owner decided.
    const id = sql<string>`coalesce(${auditEvents.payload}->>'person', ${sql.raw(`'${OWNER_ID}'`)})`;
    const people = await this.db
      .select({
        id,
        approved: sql<number>`count(*) filter (where not ${denied})::int`,
        denied: sql<number>`count(*) filter (where ${denied})::int`,
      })
      .from(auditEvents)
      .where(
        and(
          gte(auditEvents.occurredAt, since),
          eq(auditEvents.actor, "user"),
          inArray(auditEvents.eventType, [
            "action.approved",
            "action.approval_added",
            "action.denied",
          ]),
        ),
      )
      .groupBy(id);
    return {
      since,
      asked: Array.from({ length: DAYS }, (_, i) => {
        const name = dayOf(today - DAYS + 1 + i)
          .toISOString()
          .slice(0, 10);
        return {
          day: name,
          count: asked.find((it) => it.day === name)?.count ?? 0,
        };
      }),
      people,
    };
  }

  async show() {
    const [team] = await this.db.select().from(organisation);
    const rows = await this.db
      .select()
      .from(members)
      .orderBy(asc(members.createdAt), asc(members.id));
    const phones = await this.db
      .selectDistinct({ id: authPasskey.userId })
      .from(authPasskey)
      .where(
        and(
          eq(authPasskey.channel, "phone"),
          isNotNull(authPasskey.activatedAt),
        ),
      );
    const phone = (id: string) => phones.some((it) => it.id === id);
    return {
      name: team?.name ?? null,
      people: [
        {
          id: OWNER_ID,
          name: OWNER_NAME,
          email: null,
          role: "owner" as Role,
          phone: phone(OWNER_ID),
          added_at: null,
          removed_at: null,
        },
        ...rows.map((m) => ({
          id: m.id,
          name: m.name,
          email: m.email,
          role: m.role,
          phone: phone(m.id),
          added_at: m.createdAt.toISOString(),
          removed_at: m.removedAt?.toISOString() ?? null,
        })),
      ],
    };
  }

  async add(
    { name, email, role }: z.infer<typeof AddSchema>,
    via?: Via,
  ): Promise<{ id: string }> {
    return this.db.transaction(async (tx) => {
      // One at a time: the count and the address below stay true.
      const [team] = await tx.select().from(organisation).for("update");
      if (!team) throw new ConflictError(START);
      const active = await tx
        .select({ email: members.email })
        .from(members)
        .where(isNull(members.removedAt));
      if (active.some((it) => it.email === email))
        throw new ConflictError(
          "Somebody in the team has this address already.",
        );
      if (active.length >= MAX_MEMBERS)
        throw new ConflictError(`A team has at most ${MAX_MEMBERS} people.`);
      const id = ulid(this.now());
      const createdAt = new Date(this.now());
      await tx.insert(authUser).values({
        id,
        name,
        // Better Auth needs one, and nothing may find a person by it.
        email: `${id.toLowerCase()}@consent-layer.invalid`,
        emailVerified: true,
      });
      await tx.insert(members).values({ id, name, email, role, createdAt });
      await this.record(
        tx,
        "team.member_added",
        id,
        { role, details: { name, email } },
        via,
      );
      return { id };
    });
  }

  private async active(tx: Tx, id: string) {
    const [member] = await tx
      .select()
      .from(members)
      .where(and(eq(members.id, id), isNull(members.removedAt)))
      .for("update");
    if (!member) throw new NotFoundError("Nobody in the team has this id.");
    return member;
  }

  async setRole(id: string, role: MemberRole, via?: Via): Promise<void> {
    await this.db.transaction(async (tx) => {
      const { role: before } = await this.active(tx, id);
      if (before === role) return;
      await tx.update(members).set({ role }).where(eq(members.id, id));
      await this.record(
        tx,
        "team.role_changed",
        id,
        { from: before, to: role },
        via,
      );
    });
  }

  /** The name and the address of one person who left, also in the details of the audit log. */
  async erase(id: string, via?: Via): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [person] = await tx
        .select()
        .from(members)
        .where(eq(members.id, id))
        .for("update");
      if (!person) throw new NotFoundError("Nobody has this id");
      if (!person.removedAt)
        throw new ConflictError("Remove this person from the team first.");
      if (!person.email) throw new ConflictError("Erased already.");
      await erasePeople(tx, new Date(this.now() + 1), id);
      await this.record(tx, "team.member_erased", id, {}, via);
      await tx.delete(auditDetails).where(
        inArray(
          auditDetails.seq,
          tx
            .select({ seq: auditEvents.seq })
            .from(auditEvents)
            .where(
              and(
                like(auditEvents.eventType, "team.%"),
                eq(sql`${auditEvents.payload}->>'member'`, id),
              ),
            ),
        ),
      );
    });
  }

  /** Their passkeys, sessions, notifications and open links go, and their approvals stop counting. */
  async remove(
    id: string,
    via?: Via,
  ): Promise<{ passkeys: number; sessions: number }> {
    return this.db.transaction(async (tx) => {
      await this.active(tx, id);
      await tx
        .update(members)
        .set({ removedAt: new Date(this.now()) })
        .where(eq(members.id, id));
      await tx
        .update(enrollmentCodes)
        .set({
          consumedAt: new Date(this.now()),
          activateBy: null,
          devicePublicKey: null,
          pairingCodeHash: null,
        })
        .where(eq(enrollmentCodes.userId, id));
      // A passkey that they began to add: Better Auth keeps the person's name with its challenge.
      await tx
        .delete(authVerification)
        .where(like(authVerification.value, `%${id}%`));
      const keys = tx
        .select({ id: authPasskey.id })
        .from(authPasskey)
        .where(eq(authPasskey.userId, id));
      const pushes = await tx
        .delete(pushSubscriptions)
        .where(inArray(pushSubscriptions.passkeyId, keys))
        .returning({ id: pushSubscriptions.passkeyId });
      const passkeys = await tx
        .delete(authPasskey)
        .where(eq(authPasskey.userId, id))
        .returning({ id: authPasskey.id });
      const sessions = await tx
        .delete(authSession)
        .where(eq(authSession.userId, id))
        .returning({ id: authSession.id });
      const gone = { passkeys: passkeys.length, sessions: sessions.length };
      await this.record(
        tx,
        "team.member_removed",
        id,
        { ...gone, notifications: pushes.length },
        via,
      );
      return gone;
    });
  }
}
