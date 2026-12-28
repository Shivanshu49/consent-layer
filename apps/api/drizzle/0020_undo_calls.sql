CREATE TABLE "undo_calls" (
	"action_id" text PRIMARY KEY NOT NULL,
	"tool" text NOT NULL,
	"rule" text NOT NULL,
	"params_ciphertext" "bytea" NOT NULL,
	"params_nonce" "bytea" NOT NULL,
	"key_version" smallint NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"asked_at" timestamp with time zone,
	"asked_by_you" boolean,
	"taken_at" timestamp with time zone,
	"revert_id" text
);
--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "reverts" text;--> statement-breakpoint
CREATE INDEX "undo_calls_created_at_idx" ON "undo_calls" USING btree ("created_at");