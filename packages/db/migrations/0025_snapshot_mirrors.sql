CREATE TABLE "snapshot_mirrors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"snapshot_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"mirror_url" text NOT NULL,
	"provider_label" text,
	"verified_at" timestamp with time zone,
	"status" text DEFAULT 'pending' NOT NULL,
	CONSTRAINT "mirror_state" CHECK (("snapshot_mirrors"."status"='active' AND "snapshot_mirrors"."verified_at" IS NOT NULL) OR ("snapshot_mirrors"."status"='pending' AND "snapshot_mirrors"."verified_at" IS NULL)),
	CONSTRAINT "mirror_public" CHECK (length("snapshot_mirrors"."mirror_url")<=512 AND "snapshot_mirrors"."mirror_url" ~ '^https:[/]{2}([a-z0-9-]+[.])+[a-z]{2,63}(/[A-Za-z0-9_-][A-Za-z0-9._~-]*)*/$' AND ("snapshot_mirrors"."provider_label" IS NULL OR "snapshot_mirrors"."provider_label" ~ '^[A-Za-z0-9 _.-]{1,48}$'))
);
--> statement-breakpoint
ALTER TABLE "snapshot_mirrors" ADD CONSTRAINT "snapshot_mirrors_snapshot_id_model_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."model_snapshots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snapshot_mirrors" ADD CONSTRAINT "snapshot_mirrors_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mirror_owner_pin" ON "snapshot_mirrors" USING btree ("snapshot_id","node_id");
--> statement-breakpoint
CREATE VIEW public.active_mirrors AS
SELECT DISTINCT m.snapshot_id,m.mirror_url,m.provider_label,m.verified_at
FROM public.snapshot_mirrors m JOIN public.publishable_snapshots p USING(snapshot_id)
JOIN public.nodes n ON n.id=m.node_id
WHERE n.status='active' AND m.status='active' AND m.verified_at>now()-interval '7 days';
--> statement-breakpoint
GRANT SELECT ON public.active_mirrors TO weight_index_app;
--> statement-breakpoint
CREATE FUNCTION public.advertise_mirror(k text,pin uuid,base text,label text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  INSERT INTO snapshot_mirrors(snapshot_id,node_id,mirror_url,provider_label)
    SELECT pin,n.id,base,label FROM nodes n JOIN publishable_snapshots p ON p.snapshot_id=pin
    WHERE n.ed25519_public_key=k AND n.status='active'
    ON CONFLICT(snapshot_id,node_id) DO UPDATE SET id=gen_random_uuid(),mirror_url=excluded.mirror_url,
      provider_label=excluded.provider_label,status='pending',verified_at=NULL;
  RETURN FOUND;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.advertise_mirror(text,uuid,text,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.advertise_mirror(text,uuid,text,text) TO weight_index_app;
--> statement-breakpoint
GRANT SELECT(id,snapshot_id,mirror_url,status,verified_at), UPDATE(status,verified_at) ON public.snapshot_mirrors TO weight_index_verifier;
