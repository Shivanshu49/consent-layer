ALTER TABLE "auth_enrollment_codes" ADD COLUMN "redeemed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD COLUMN "handle_hash" text;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD COLUMN "handle_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD CONSTRAINT "auth_enrollment_codes_handleHash_unique" UNIQUE("handle_hash");