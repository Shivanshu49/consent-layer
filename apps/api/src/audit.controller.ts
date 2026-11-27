import { Controller, Get, Query } from "@nestjs/common";
import { z } from "zod";
import { AuditLog } from "./audit.js";
import { Effect, Scopes, parse } from "./http.js";

const AuditQuery = z.strictObject({
  agent: z.string().min(1).max(200).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  /** Cursor: the `next_after` of the previous page. */
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/** The audit log (P1.5): approver-only, read-only. */
@Controller("audit")
export class AuditController {
  constructor(private readonly audit: AuditLog) {}

  @Get()
  @Scopes("approver")
  @Effect("none")
  list(@Query() query: unknown) {
    const q = parse(AuditQuery, query);
    return this.audit.list({
      ...(q.agent ? { agent: q.agent } : {}),
      ...(q.from ? { from: new Date(q.from) } : {}),
      ...(q.to ? { to: new Date(q.to) } : {}),
      ...(q.after !== undefined ? { after: q.after } : {}),
      limit: q.limit,
    });
  }

  /** Recomputes the chain and checks the signed checkpoints. */
  @Get("verify")
  @Scopes("approver")
  @Effect("none")
  verify() {
    return this.audit.verify();
  }
}
