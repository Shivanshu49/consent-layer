ALTER TABLE "auth_passkey" ADD COLUMN "activated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD COLUMN "id" text;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD COLUMN "credential_id" text;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD COLUMN "activate_by" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD CONSTRAINT "auth_enrollment_codes_id_unique" UNIQUE("id");