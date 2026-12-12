ALTER TYPE "public"."license_type" ADD VALUE 'bsd_2_clause' BEFORE 'bsd_3_clause';--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "current_hf_commit_sha" text;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "redistribution_allowed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "bt_v2_infohash" text;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "active_seeders" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "node_backups" ADD COLUMN "is_seeding" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "models" ADD CONSTRAINT "models_current_commit" CHECK ("models"."current_hf_commit_sha" ~ '^[0-9a-f]{40}$');--> statement-breakpoint
ALTER TABLE "models" ADD CONSTRAINT "models_redistribution_license" CHECK (NOT "models"."redistribution_allowed" OR (
      "models"."current_hf_commit_sha" IS NOT NULL AND "models"."license_name" IS NOT NULL AND
      lower("models"."license_name") IN ('mit', 'apache-2.0', 'bsd-2-clause', 'bsd-3-clause')
      AND "models"."license_type"::text = translate(lower("models"."license_name"), '-.', '__')
    ));--> statement-breakpoint
ALTER TABLE "models" ADD CONSTRAINT "models_infohash" CHECK ("models"."bt_v2_infohash" IS NULL OR (
      "models"."redistribution_allowed" AND "models"."bt_v2_infohash" ~ '^[0-9a-f]{64}$'
    ));--> statement-breakpoint
ALTER TABLE "models" ADD CONSTRAINT "models_seeders" CHECK ("models"."active_seeders" >= 0 AND
      ("models"."active_seeders" = 0 OR "models"."bt_v2_infohash" IS NOT NULL));