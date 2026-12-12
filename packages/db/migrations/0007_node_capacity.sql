ALTER TABLE "nodes" ADD COLUMN "capacity_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "write_receipts" ADD COLUMN "registration" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "write_receipts_registration" ON "write_receipts" USING btree ("accepted_at") WHERE "write_receipts"."registration";--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_capacity_range" CHECK ("nodes"."capacity_bytes" BETWEEN 0 AND 9007199254740991);