ALTER TABLE "models" ADD COLUMN "bt_layout" text;--> statement-breakpoint
ALTER TABLE "models" ADD CONSTRAINT "models_layout" CHECK ("models"."bt_layout" IS NULL OR ("models"."bt_layout" = 'openface' AND "models"."bt_v1_infohash" IS NOT NULL));--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.clear_swarm() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.bt_v1_infohash:=NULL;
  NEW.bt_piece_length:=NULL;
  NEW.bt_trackers:=NULL;
  NEW.bt_layout:=NULL;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- The default keeps callers that send five values working.
DROP FUNCTION public.publish_shared_swarm(uuid,text,text,integer,text[]);
--> statement-breakpoint
CREATE FUNCTION public.publish_shared_swarm(target uuid,v2 text,v1 text,piece integer,urls text[],layout text DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, public, pg_temp AS $$
BEGIN
  IF v2 IS NULL OR NOT publish_swarm(target,v2) THEN RETURN false; END IF;
  UPDATE models m SET bt_v1_infohash=v1,bt_piece_length=piece,bt_trackers=urls,bt_layout=layout FROM model_snapshots s
    WHERE s.id=target AND s.model_id=m.id AND m.bt_v2_infohash=v2;
  RETURN FOUND;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.publish_shared_swarm(uuid,text,text,integer,text[],text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.publish_shared_swarm(uuid,text,text,integer,text[],text) TO weight_index_verifier;
