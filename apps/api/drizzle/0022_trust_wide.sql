ALTER TABLE "actions" ADD COLUMN "trust_wide_key" text;--> statement-breakpoint
CREATE INDEX "actions_trust_wide_idx" ON "actions" USING btree ("trust_wide_key","approved_at") WHERE "actions"."trust_wide_key" is not null;--> statement-breakpoint
CREATE INDEX "actions_asked_idx" ON "actions" USING btree ("seq") WHERE "actions"."rule_id" = 'risk_tier' and "actions"."decision" = 'ASK';