ALTER TABLE "auth_passkey" ADD COLUMN "channel" text DEFAULT 'desktop' NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_passkey" ADD COLUMN "device_public_key" text;--> statement-breakpoint
ALTER TABLE "auth_passkey" ADD COLUMN "device_key_fingerprint" text;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD COLUMN "channel" text DEFAULT 'desktop' NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD COLUMN "device_public_key" text;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD COLUMN "pairing_code_hash" text;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD COLUMN "pairing_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD COLUMN "pairing_attempts" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_passkey" ADD CONSTRAINT "auth_passkey_deviceKeyFingerprint_unique" UNIQUE("device_key_fingerprint");--> statement-breakpoint
ALTER TABLE "auth_passkey" ADD CONSTRAINT "auth_passkey_channel_check" CHECK ("auth_passkey"."channel" in ('desktop', 'phone'));--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD CONSTRAINT "auth_enrollment_codes_channel_check" CHECK ("auth_enrollment_codes"."channel" in ('desktop', 'phone'));