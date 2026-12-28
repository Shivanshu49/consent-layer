CREATE TABLE "trust" (
	"id" text PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"subject" jsonb NOT NULL,
	"approvals" jsonb NOT NULL,
	"approved_at" timestamp with time zone NOT NULL,
	"offer_until" timestamp with time zone,
	"confirmed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "trust_key" text;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "tool_hash" text;--> statement-breakpoint
CREATE UNIQUE INDEX "trust_key_idx" ON "trust" USING btree ("key");--> statement-breakpoint
CREATE INDEX "actions_trust_idx" ON "actions" USING btree ("trust_key") WHERE "actions"."rule_id" = 'trust' and "actions"."finished_at" is null;