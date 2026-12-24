ALTER TABLE "models" DROP CONSTRAINT "models_redistribution_license";--> statement-breakpoint
ALTER TABLE "models" ADD CONSTRAINT "models_redistribution_license" CHECK (NOT "models"."redistribution_allowed" OR (
      "models"."current_hf_commit_sha" IS NOT NULL AND "models"."license_name" IS NOT NULL AND
      CASE WHEN lower("models"."license_name") IN ('mit', 'apache-2.0', 'bsd-2-clause', 'bsd-3-clause')
        THEN "models"."license_type"::text = translate(lower("models"."license_name"), '-.', '__')
        ELSE lower("models"."license_name") IN ('modified-mit', 'kimi-k3', 'kimi-k3.1-pro') AND "models"."license_type"::text = 'unknown' END
    ));