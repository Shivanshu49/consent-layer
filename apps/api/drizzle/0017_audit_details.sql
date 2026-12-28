CREATE TABLE "audit_details" (
	"seq" bigint PRIMARY KEY NOT NULL,
	"salt" text NOT NULL,
	"content" jsonb NOT NULL
);
--> statement-breakpoint
-- An erasure deletes details, and the log records it. Nobody changes them.
CREATE OR REPLACE FUNCTION consent_audit_details_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the details of an audit event cannot change: % on % is not allowed', TG_OP, TG_TABLE_NAME;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_details_fixed BEFORE UPDATE ON "audit_details"
  FOR EACH ROW EXECUTE FUNCTION consent_audit_details_fixed();
