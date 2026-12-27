ALTER TABLE "actions" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "recipients" text[];--> statement-breakpoint
CREATE INDEX "actions_recipients_idx" ON "actions" USING gin ("recipients") WHERE "actions"."status" = 'done';