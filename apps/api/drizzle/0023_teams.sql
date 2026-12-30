CREATE TYPE "public"."member_role" AS ENUM('admin', 'approver', 'auditor');--> statement-breakpoint
CREATE TABLE "approvals" (
	"op" text NOT NULL,
	"target" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "approvals_op_target_user_id_pk" PRIMARY KEY("op","target","user_id")
);
--> statement-breakpoint
CREATE TABLE "members" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"role" "member_role" NOT NULL,
	"sso_issuer" text,
	"sso_subject" text,
	"created_at" timestamp with time zone NOT NULL,
	"removed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "organisation" (
	"id" smallint PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "organisation_one_row" CHECK ("organisation"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "people" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD COLUMN "user_id" text DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_id_auth_user_id_fk" FOREIGN KEY ("id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approvals_user_idx" ON "approvals" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "members_email_idx" ON "members" USING btree ("email") WHERE "members"."removed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "members_sso_idx" ON "members" USING btree ("sso_issuer","sso_subject") WHERE "members"."removed_at" is null;--> statement-breakpoint
ALTER TABLE "auth_enrollment_codes" ADD CONSTRAINT "auth_enrollment_codes_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;