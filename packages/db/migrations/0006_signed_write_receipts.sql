CREATE TABLE "write_receipts" (
	"public_key" text NOT NULL,
	"nonce" text NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "write_receipts_key_hex" CHECK ("write_receipts"."public_key" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "write_receipts_nonce_hex" CHECK ("write_receipts"."nonce" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "write_receipts_once" ON "write_receipts" USING btree ("public_key","nonce");--> statement-breakpoint
CREATE INDEX "write_receipts_recent" ON "write_receipts" USING btree ("public_key","accepted_at");--> statement-breakpoint
CREATE INDEX "write_receipts_cleanup" ON "write_receipts" USING btree ("accepted_at");