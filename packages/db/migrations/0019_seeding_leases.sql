CREATE TABLE "seeding_leases" (
	"node_id" uuid NOT NULL,
	"snapshot_id" uuid NOT NULL,
	"infohash" text NOT NULL,
	"reported_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "seeding_lease_hash" CHECK ("seeding_leases"."infohash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "seeding_lease_duration" CHECK ("seeding_leases"."expires_at" = "seeding_leases"."reported_at" + interval '1 hour')
);
--> statement-breakpoint
ALTER TABLE "seeding_leases" ADD CONSTRAINT "seeding_leases_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seeding_leases" ADD CONSTRAINT "seeding_leases_snapshot_id_model_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."model_snapshots"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "seeding_lease_owner" ON "seeding_leases" USING btree ("node_id","snapshot_id");--> statement-breakpoint
CREATE INDEX "seeding_lease_current" ON "seeding_leases" USING btree ("snapshot_id","expires_at");