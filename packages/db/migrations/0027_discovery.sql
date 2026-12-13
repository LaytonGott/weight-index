CREATE TABLE "submissions" (
	"repo" text PRIMARY KEY NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"token" uuid DEFAULT gen_random_uuid() NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "submission_state" CHECK ("submissions"."state" IN ('pending','indexed','failed'))
);
--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "kv_bytes" integer;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "max_context" integer;