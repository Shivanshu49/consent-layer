CREATE TABLE "tool_pins" (
	"server" text NOT NULL,
	"tool" text NOT NULL,
	"hash" text NOT NULL,
	"definition" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "tool_pins_server_tool_hash_pk" PRIMARY KEY("server","tool","hash")
);
--> statement-breakpoint
CREATE TABLE "tool_reviews" (
	"id" text PRIMARY KEY NOT NULL,
	"gateway" text NOT NULL,
	"server" text NOT NULL,
	"tools" text NOT NULL,
	"count" smallint NOT NULL,
	"content_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tool_servers" (
	"server" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "tool_reviews_gateway_idx" ON "tool_reviews" USING btree ("gateway","server");