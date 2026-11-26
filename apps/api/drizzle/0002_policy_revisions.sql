CREATE TYPE "public"."revision_status" AS ENUM('pending', 'confirmed', 'superseded');--> statement-breakpoint
CREATE TABLE "gateways" (
	"id" text PRIMARY KEY NOT NULL,
	"confirmed_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "policy_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"status" "revision_status" NOT NULL,
	"content" jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"proposed_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "policy_revisions_status_idx" ON "policy_revisions" USING btree ("status","created_at");