CREATE TABLE "auth_password" (
	"id" integer PRIMARY KEY NOT NULL,
	"password_hash" text NOT NULL,
	"secret_ciphertext" "bytea" NOT NULL,
	"secret_nonce" "bytea" NOT NULL,
	"key_version" integer NOT NULL,
	"last_step" bigint NOT NULL,
	"wrong_codes" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "auth_password_one_row" CHECK ("auth_password"."id" = 1)
);
