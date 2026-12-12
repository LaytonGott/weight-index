CREATE TABLE "reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" uuid NOT NULL,
	"snapshot_id" uuid NOT NULL,
	"reserved_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "reservations_duration" CHECK ("reservations"."expires_at" = "reservations"."reserved_at" + interval '48 hours')
);
--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_snapshot_id_model_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."model_snapshots"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reservations_owner_snapshot" ON "reservations" USING btree ("node_id","snapshot_id");--> statement-breakpoint
CREATE INDEX "reservations_live" ON "reservations" USING btree ("snapshot_id","expires_at");