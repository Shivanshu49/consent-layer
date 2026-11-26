CREATE TYPE "public"."action_status" AS ENUM('proposed', 'executing', 'done', 'failed', 'staged', 'cancelled', 'pending_approval', 'approved', 'denied', 'expired');--> statement-breakpoint
CREATE TYPE "public"."decision_kind" AS ENUM('ALLOW', 'DELAY', 'ASK', 'DENY');--> statement-breakpoint
CREATE TABLE "actions" (
	"id" text PRIMARY KEY NOT NULL,
	"agent" text NOT NULL,
	"server" text NOT NULL,
	"tool" text NOT NULL,
	"action" text NOT NULL,
	"risk" smallint NOT NULL,
	"provenance" text NOT NULL,
	"provenance_detail" text,
	"decision" "decision_kind" NOT NULL,
	"rule_id" text NOT NULL,
	"reason" text NOT NULL,
	"status" "action_status" NOT NULL,
	"status_reason" text,
	"params_preview" jsonb NOT NULL,
	"limit_params" jsonb NOT NULL,
	"params_ciphertext" "bytea",
	"params_nonce" "bytea",
	"key_version" smallint,
	"dedupe_key" text,
	"gateway_id" text,
	"error" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"execute_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone,
	"approved_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"id" smallint PRIMARY KEY NOT NULL,
	"kill_switch" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "actions_status_idx" ON "actions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "actions_created_at_idx" ON "actions" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "actions_held_dedupe_idx" ON "actions" USING btree ("dedupe_key") WHERE "actions"."status" in ('staged', 'pending_approval');