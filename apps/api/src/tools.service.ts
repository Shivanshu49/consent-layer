import {
  type ToolDefinition,
  type ToolReviewContent,
  type ToolReviewView,
  type ToolUpload,
  type ToolUploadResponse,
  scanTool,
  toolHash,
  toolMessage,
  toolReviewHash,
} from "@consent-layer/core";
import { BadRequestException } from "@nestjs/common";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AuditLog } from "./audit.js";
import { type Db, toolPins, toolReviews, toolServers } from "./db.js";
import { requireTrustedDisplay } from "./enrollments.js";
import {
  ConflictError,
  NotFoundError,
  TooManyRequestsError,
} from "./errors.js";
import {
  type PoliciesService,
  ProposalRateLimiter,
} from "./policies.service.js";
import type { Via } from "./step-up.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type ReviewRow = typeof toolReviews.$inferSelect;

/** Uploads and confirmations one at a time: "first use" and "one review" stay true. */
const TOOLS_LOCK = 0x434c0006;

const contentOf = (row: ReviewRow): ToolReviewContent => ({
  server: row.server,
  tools: JSON.parse(row.tools) as ToolReviewContent["tools"],
});

/**
 * Tool definitions (M3). The first list of a server is trusted, as you did when you installed it,
 * except what looks like an attack. After that, a new or changed definition waits for you, and so
 * do the calls of its tool. A gateway can only add to what waits; only you can confirm.
 */
export class ToolsService {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditLog,
    private readonly policies: PoliciesService,
    private readonly now: () => number = Date.now,
    /** A gateway uploads at its start, on a change, and twice a minute while a tool waits. */
    private readonly limiter = new ProposalRateLimiter(
      db,
      "tools",
      {
        confirmedPerMin: 600,
        unconfirmedPerMin: 60,
        unconfirmedGlobalPerMin: 120,
      },
      now,
    ),
  ) {}

  /** Whether you know this definition of this tool. */
  async known(tx: Tx, server: string, tool: string, hash: string) {
    const [row] = await tx
      .select({ hash: toolPins.hash })
      .from(toolPins)
      .where(
        and(
          eq(toolPins.server, server),
          eq(toolPins.tool, tool),
          eq(toolPins.hash, hash),
        ),
      );
    return row !== undefined;
  }

  /** What the server says about a tool whose definition you know. */
  async definition(server: string, tool: string, hash: string) {
    const [row] = await this.db
      .select({ definition: toolPins.definition })
      .from(toolPins)
      .where(
        and(
          eq(toolPins.server, server),
          eq(toolPins.tool, tool),
          eq(toolPins.hash, hash),
        ),
      );
    return row && (JSON.parse(row.definition) as ToolDefinition);
  }

  async upload(req: ToolUpload): Promise<ToolUploadResponse> {
    const confirmed = await this.policies.isConfirmedGateway(req.gateway_id);
    if (!(await this.limiter.take(req.gateway_id, confirmed)))
      throw new TooManyRequestsError(
        "Too many tool lists from this gateway; try again in a minute",
      );
    // Outside the transaction: hashing and scanning can take a while.
    const offered = req.tools.map((definition) => {
      const name = definition.name;
      try {
        const text = toolMessage(definition);
        return {
          name,
          text,
          hash: toolHash(definition),
          findings: scanTool(definition).map((f) => f.code),
        };
      } catch {
        throw new BadRequestException(
          `The definition of ${name} cannot be stored`,
        );
      }
    });
    const at = new Date(this.now());
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${TOOLS_LOCK})`);
      const pins = await tx
        .select()
        .from(toolPins)
        .where(eq(toolPins.server, req.server))
        .orderBy(desc(toolPins.createdAt));
      const known = new Set(pins.map((p) => `${p.tool} ${p.hash}`));
      const unknown = offered.filter((o) => !known.has(`${o.name} ${o.hash}`));
      const [firstUse] = await tx
        .insert(toolServers)
        .values({ server: req.server, createdAt: at })
        .onConflictDoNothing()
        .returning();
      const trusted = firstUse
        ? unknown.filter((o) => o.findings.length === 0)
        : [];
      if (trusted.length > 0) {
        await this.policies.touchGateway(tx, req.gateway_id);
        await tx.insert(toolPins).values(
          trusted.map((o) => ({
            server: req.server,
            tool: o.name,
            hash: o.hash,
            definition: o.text,
            createdAt: at,
          })),
        );
        await this.record(tx, "tools.first_use", "agent", {
          gateway_id: req.gateway_id,
          server: req.server,
          tools: trusted.length,
        });
      }
      const waiting = unknown
        .filter((o) => !trusted.includes(o))
        .sort((a, b) => (a.name < b.name ? -1 : 1));
      const mine = and(
        eq(toolReviews.gateway, req.gateway_id),
        eq(toolReviews.server, req.server),
      );
      const [own] = await tx.select().from(toolReviews).where(mine);
      if (waiting.length === 0) {
        if (own) await tx.delete(toolReviews).where(mine);
        return { review: null, held: [] };
      }
      const held = waiting.map((o) => o.name);
      const tools = waiting.map((o) => ({
        definition: JSON.parse(o.text) as ToolDefinition,
        previous: JSON.parse(
          pins.find((p) => p.tool === o.name)?.definition ?? "null",
        ) as ToolDefinition | null,
      }));
      const contentHash = toolReviewHash({ server: req.server, tools });
      if (own?.contentHash === contentHash) return { review: own.id, held };
      await this.policies.touchGateway(tx, req.gateway_id);
      if (own) await tx.delete(toolReviews).where(mine);
      const id = ulid(this.now());
      await tx.insert(toolReviews).values({
        id,
        gateway: req.gateway_id,
        server: req.server,
        tools: JSON.stringify(tools),
        count: tools.length,
        contentHash,
        createdAt: at,
      });
      await this.record(tx, "tools.changed", "agent", {
        review_id: id,
        content_hash: contentHash,
        gateway_id: req.gateway_id,
        server: req.server,
        tools: held.slice(0, 20),
        count: held.length,
        findings: [...new Set(waiting.flatMap((o) => o.findings))],
      });
      return { review: id, held };
    });
  }

  /** The reviews that wait, newest first, without the definitions. */
  async list(limit: number, after?: string) {
    const rows = await this.db
      .select({
        id: toolReviews.id,
        server: toolReviews.server,
        proposed_by: toolReviews.gateway,
        created: toolReviews.createdAt,
        tools: toolReviews.count,
      })
      .from(toolReviews)
      .where(after ? lt(toolReviews.id, after) : undefined)
      .orderBy(desc(toolReviews.id))
      .limit(limit);
    return rows.map(({ created, ...row }) => ({
      ...row,
      created_at: created.toISOString(),
    }));
  }

  async get(id: string): Promise<ToolReviewView> {
    const [row] = await this.db
      .select()
      .from(toolReviews)
      .where(eq(toolReviews.id, id));
    if (!row) throw new NotFoundError(`No tool review ${id}`);
    return {
      id: row.id,
      proposed_by: row.gateway,
      created_at: row.createdAt.toISOString(),
      content_hash: row.contentHash,
      ...contentOf(row),
    };
  }

  /** Approver scope: you know these definitions from now on, if they are the ones you were shown. */
  async confirm(id: string, shown: string, via?: Via) {
    return this.db.transaction(async (tx) => {
      await requireTrustedDisplay(tx, via, "confirm_tools");
      await tx.execute(sql`select pg_advisory_xact_lock(${TOOLS_LOCK})`);
      const [row] = await tx
        .select()
        .from(toolReviews)
        .where(eq(toolReviews.id, id));
      if (!row)
        throw new NotFoundError(
          `No tool review ${id}. The tools changed again, or you confirmed them already.`,
        );
      const content = contentOf(row);
      if (toolReviewHash(content) !== shown)
        throw new ConflictError(
          "Cannot confirm: these are not the definitions that you reviewed. Review them again.",
        );
      await tx
        .insert(toolPins)
        .values(
          content.tools.map(({ definition }) => ({
            server: row.server,
            tool: definition.name,
            hash: toolHash(definition),
            definition: toolMessage(definition),
            createdAt: new Date(this.now()),
          })),
        )
        .onConflictDoNothing();
      await tx.delete(toolReviews).where(eq(toolReviews.id, id));
      await this.record(tx, "tools.confirmed", "user", {
        review_id: id,
        content_hash: shown,
        gateway_id: row.gateway,
        server: row.server,
        tools: content.tools.slice(0, 20).map((t) => t.definition.name),
        count: row.count,
        ...via,
      });
      return { id, confirmed: true };
    });
  }

  private record(
    tx: Tx,
    event_type: string,
    actor: "agent" | "user",
    payload: Record<string, unknown>,
  ) {
    return this.audit.append(tx, [{ event_type, actor, payload }]);
  }
}
