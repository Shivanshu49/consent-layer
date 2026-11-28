-- Sessions opened before passkey activation (0007) may come from a passkey nobody activated in
-- the terminal: end every session, so each one now open was signed in with an active passkey.
DELETE FROM "auth_session";--> statement-breakpoint
-- One enrolment per credential id: an enrolment whose id another (earlier) one already claimed
-- did not add that passkey, so it is unlinked before the constraint goes on.
UPDATE "auth_enrollment_codes" AS e SET "credential_id" = NULL, "activate_by" = NULL
WHERE e."credential_id" IS NOT NULL AND EXISTS (
  SELECT 1 FROM "auth_enrollment_codes" AS o
  WHERE o."credential_id" = e."credential_id"
    AND (o."created_at", o."code_hash") < (e."created_at", e."code_hash")
);--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD CONSTRAINT "auth_enrollment_codes_credentialId_unique" UNIQUE("credential_id");
