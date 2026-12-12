CREATE TYPE "public"."backup_status" AS ENUM('claimed', 'verified', 'failed', 'stale');--> statement-breakpoint
CREATE TYPE "public"."challenge_status" AS ENUM('banked', 'issued', 'passed', 'failed', 'expired', 'unverifiable');--> statement-breakpoint
CREATE TYPE "public"."license_type" AS ENUM('apache_2_0', 'mit', 'bsd_3_clause', 'cc_by_4_0', 'cc_by_sa_4_0', 'cc_by_nc_4_0', 'openrail', 'openrail_m', 'llama_community', 'gemma', 'qwen', 'deepseek', 'other_open', 'other_restricted', 'unknown');--> statement-breakpoint
CREATE TYPE "public"."node_auth_method" AS ENUM('github', 'ed25519');--> statement-breakpoint
CREATE TYPE "public"."node_status" AS ENUM('active', 'suspended', 'retired');--> statement-breakpoint
CREATE TYPE "public"."reference_source" AS ENUM('precomputed', 'origin_range');--> statement-breakpoint
CREATE TYPE "public"."sha256_source" AS ENUM('hf_lfs', 'verifier');--> statement-breakpoint
CREATE TABLE "model_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"snapshot_id" uuid NOT NULL,
	"path" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"is_lfs" boolean NOT NULL,
	"sha256" text,
	"sha256_source" "sha256_source",
	"git_blob_sha1" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_files_size_nonnegative" CHECK ("model_files"."size_bytes" >= 0),
	CONSTRAINT "model_files_path_nonempty" CHECK (length("model_files"."path") > 0 AND "model_files"."path" !~ '(^|/)([.]{1,2}|)(/|$)' AND strpos("model_files"."path", chr(92)) = 0 AND strpos("model_files"."path", ':') = 0),
	CONSTRAINT "model_files_sha256_format" CHECK ("model_files"."sha256" IS NULL OR "model_files"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "model_files_git_blob_sha1_format" CHECK ("model_files"."git_blob_sha1" IS NULL OR "model_files"."git_blob_sha1" ~ '^[0-9a-f]{40}$'),
	CONSTRAINT "model_files_sha256_has_source" CHECK (("model_files"."sha256" IS NULL) = ("model_files"."sha256_source" IS NULL)),
	CONSTRAINT "model_files_lfs_has_sha256" CHECK (NOT "model_files"."is_lfs" OR ("model_files"."sha256" IS NOT NULL AND "model_files"."sha256_source" = 'hf_lfs')),
	CONSTRAINT "model_files_non_lfs_identity" CHECK ("model_files"."is_lfs" OR ("model_files"."git_blob_sha1" IS NOT NULL AND ("model_files"."sha256_source" IS NULL OR "model_files"."sha256_source" = 'verifier')))
);
--> statement-breakpoint
CREATE TABLE "model_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"model_id" uuid NOT NULL,
	"hf_commit_sha" text NOT NULL,
	"sealed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_snapshots_commit_format" CHECK ("model_snapshots"."hf_commit_sha" ~ '^[0-9a-f]{40}$')
);
--> statement-breakpoint
CREATE TABLE "models" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"hf_repo_id" text NOT NULL,
	"display_name" text NOT NULL,
	"publisher" text NOT NULL,
	"origin_country" text,
	"license_type" "license_type" DEFAULT 'unknown' NOT NULL,
	"license_name" text,
	"parameter_count" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "models_hf_repo_id_format" CHECK ("models"."hf_repo_id" ~ '^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$'),
	CONSTRAINT "models_origin_country_iso" CHECK ("models"."origin_country" IS NULL OR "models"."origin_country" ~ '^[A-Z]{2}$'),
	CONSTRAINT "models_parameter_count_positive" CHECK ("models"."parameter_count" IS NULL OR "models"."parameter_count" > 0)
);
--> statement-breakpoint
CREATE TABLE "node_backups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"status" "backup_status" DEFAULT 'claimed' NOT NULL,
	"last_passed_at" timestamp with time zone,
	"last_failed_at" timestamp with time zone,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "node_backups_failures_nonnegative" CHECK ("node_backups"."consecutive_failures" >= 0),
	CONSTRAINT "node_backups_verified_has_pass" CHECK ("node_backups"."status" <> 'verified' OR (
        "node_backups"."last_passed_at" IS NOT NULL
        AND ("node_backups"."last_failed_at" IS NULL OR "node_backups"."last_failed_at" < "node_backups"."last_passed_at")
      ))
);
--> statement-breakpoint
CREATE TABLE "nodes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"auth_method" "node_auth_method" NOT NULL,
	"github_handle" text,
	"ed25519_public_key" text,
	"status" "node_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nodes_exactly_one_identity" CHECK ((
        "nodes"."auth_method" = 'github'
        AND "nodes"."github_handle" IS NOT NULL
        AND "nodes"."ed25519_public_key" IS NULL
      ) OR (
        "nodes"."auth_method" = 'ed25519'
        AND "nodes"."ed25519_public_key" IS NOT NULL
        AND "nodes"."github_handle" IS NULL
      )),
	CONSTRAINT "nodes_github_handle_format" CHECK ("nodes"."github_handle" IS NULL OR "nodes"."github_handle" ~ '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$'),
	CONSTRAINT "nodes_ed25519_public_key_format" CHECK ("nodes"."ed25519_public_key" IS NULL OR "nodes"."ed25519_public_key" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "verification_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"file_id" uuid NOT NULL,
	"node_id" uuid,
	"offset" bigint NOT NULL,
	"length" integer NOT NULL,
	"nonce" text NOT NULL,
	"expected_digest" text,
	"reference_source" "reference_source",
	"status" "challenge_status" NOT NULL,
	"response_digest" text,
	"issued_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"responded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "verification_challenges_offset_nonnegative" CHECK ("verification_challenges"."offset" >= 0),
	CONSTRAINT "verification_challenges_length_bounds" CHECK ("verification_challenges"."length" BETWEEN 1 AND 1048576),
	CONSTRAINT "verification_challenges_nonce_format" CHECK ("verification_challenges"."nonce" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "verification_challenges_expected_digest_format" CHECK ("verification_challenges"."expected_digest" IS NULL OR "verification_challenges"."expected_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "verification_challenges_response_digest_format" CHECK ("verification_challenges"."response_digest" IS NULL OR "verification_challenges"."response_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "verification_challenges_digest_has_source" CHECK (("verification_challenges"."expected_digest" IS NULL) = ("verification_challenges"."reference_source" IS NULL)),
	CONSTRAINT "verification_challenges_fail_closed" CHECK ("verification_challenges"."status" = 'unverifiable' OR "verification_challenges"."expected_digest" IS NOT NULL),
	CONSTRAINT "verification_challenges_banked_shape" CHECK ("verification_challenges"."status" <> 'banked' OR (
        "verification_challenges"."node_id" IS NULL AND "verification_challenges"."issued_at" IS NULL AND "verification_challenges"."expires_at" IS NULL AND "verification_challenges"."reference_source" = 'precomputed'
      )),
	CONSTRAINT "verification_challenges_issued_shape" CHECK ("verification_challenges"."status" NOT IN ('issued', 'passed', 'failed', 'expired') OR (
        "verification_challenges"."node_id" IS NOT NULL AND "verification_challenges"."issued_at" IS NOT NULL
        AND "verification_challenges"."expires_at" IS NOT NULL AND "verification_challenges"."expires_at" = "verification_challenges"."issued_at" + interval '10 minutes'
      )),
	CONSTRAINT "verification_challenges_unanswered" CHECK ("verification_challenges"."status" IN ('passed', 'failed') OR (
        "verification_challenges"."response_digest" IS NULL AND "verification_challenges"."responded_at" IS NULL
      )),
	CONSTRAINT "verification_challenges_answered_shape" CHECK ("verification_challenges"."status" NOT IN ('passed', 'failed') OR (
        "verification_challenges"."response_digest" IS NOT NULL AND "verification_challenges"."responded_at" IS NOT NULL
      )),
	CONSTRAINT "verification_challenges_pass_matches" CHECK ("verification_challenges"."status" <> 'passed' OR (
        "verification_challenges"."response_digest" = "verification_challenges"."expected_digest" AND "verification_challenges"."responded_at" >= "verification_challenges"."issued_at" AND "verification_challenges"."responded_at" < "verification_challenges"."expires_at"
      ))
);
--> statement-breakpoint
ALTER TABLE "model_files" ADD CONSTRAINT "model_files_snapshot_id_model_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."model_snapshots"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_snapshots" ADD CONSTRAINT "model_snapshots_model_id_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_backups" ADD CONSTRAINT "node_backups_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_backups" ADD CONSTRAINT "node_backups_file_id_model_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."model_files"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD CONSTRAINT "verification_challenges_file_id_model_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."model_files"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD CONSTRAINT "verification_challenges_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "model_files_snapshot_path_uq" ON "model_files" USING btree ("snapshot_id","path");--> statement-breakpoint
CREATE INDEX "model_files_sha256_idx" ON "model_files" USING btree ("sha256");--> statement-breakpoint
CREATE UNIQUE INDEX "model_snapshots_model_commit_uq" ON "model_snapshots" USING btree ("model_id","hf_commit_sha");--> statement-breakpoint
CREATE UNIQUE INDEX "models_hf_repo_id_uq" ON "models" USING btree ("hf_repo_id");--> statement-breakpoint
CREATE INDEX "models_license_type_idx" ON "models" USING btree ("license_type");--> statement-breakpoint
CREATE INDEX "models_origin_country_idx" ON "models" USING btree ("origin_country");--> statement-breakpoint
CREATE UNIQUE INDEX "node_backups_node_file_uq" ON "node_backups" USING btree ("node_id","file_id");--> statement-breakpoint
CREATE INDEX "node_backups_file_status_idx" ON "node_backups" USING btree ("file_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "nodes_github_handle_uq" ON "nodes" USING btree (lower("github_handle"));--> statement-breakpoint
CREATE UNIQUE INDEX "nodes_ed25519_public_key_uq" ON "nodes" USING btree ("ed25519_public_key");--> statement-breakpoint
CREATE UNIQUE INDEX "verification_challenges_nonce_uq" ON "verification_challenges" USING btree ("nonce");--> statement-breakpoint
CREATE INDEX "verification_challenges_bank_idx" ON "verification_challenges" USING btree ("file_id") WHERE "verification_challenges"."status" = 'banked';--> statement-breakpoint
CREATE INDEX "verification_challenges_node_file_idx" ON "verification_challenges" USING btree ("node_id","file_id");--> statement-breakpoint
CREATE UNIQUE INDEX "verification_challenges_one_open_uq" ON "verification_challenges" USING btree ("node_id","file_id") WHERE "verification_challenges"."status" = 'issued';