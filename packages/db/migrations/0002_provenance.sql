CREATE TABLE "file_checksums" (
	"file_id" uuid PRIMARY KEY NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_checksums_format" CHECK ("file_checksums"."sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "node_backups" DROP CONSTRAINT "node_backups_node_id_nodes_id_fk";
--> statement-breakpoint
ALTER TABLE "verification_challenges" DROP CONSTRAINT "verification_challenges_node_id_nodes_id_fk";
--> statement-breakpoint
ALTER TABLE "model_snapshots" ADD COLUMN "origin_country" text;--> statement-breakpoint
ALTER TABLE "model_snapshots" ADD COLUMN "license_type" "license_type" DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE "model_snapshots" ADD COLUMN "license_name" text;--> statement-breakpoint
ALTER TABLE "file_checksums" ADD CONSTRAINT "file_checksums_file_id_model_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."model_files"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_backups" ADD CONSTRAINT "node_backups_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD CONSTRAINT "verification_challenges_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_snapshots" ADD CONSTRAINT "model_snapshots_country_iso" CHECK ("model_snapshots"."origin_country" IS NULL OR "model_snapshots"."origin_country" ~ '^[A-Z]{2}$');--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD CONSTRAINT "verification_challenges_unverifiable_shape" CHECK ("verification_challenges"."status" <> 'unverifiable' OR (
        "verification_challenges"."node_id" IS NULL AND "verification_challenges"."issued_at" IS NULL AND "verification_challenges"."expires_at" IS NULL
        AND "verification_challenges"."expected_digest" IS NULL
      ));