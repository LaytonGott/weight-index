ALTER TABLE "models" ADD COLUMN "format" text DEFAULT 'safetensors' NOT NULL;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "variant_type" text DEFAULT 'base' NOT NULL;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "vram_gb_estimate" integer;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "downloads" bigint DEFAULT 0 NOT NULL;