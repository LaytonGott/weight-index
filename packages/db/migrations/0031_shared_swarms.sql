ALTER TABLE "models" ADD COLUMN "bt_v1_infohash" text;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "bt_piece_length" integer;--> statement-breakpoint
ALTER TABLE "models" ADD COLUMN "bt_trackers" text[];--> statement-breakpoint
ALTER TABLE "models" ADD CONSTRAINT "models_swarm" CHECK (num_nonnulls("models"."bt_v1_infohash", "models"."bt_piece_length", "models"."bt_trackers") = 0 OR (
      num_nonnulls("models"."bt_v2_infohash", "models"."bt_v1_infohash", "models"."bt_piece_length", "models"."bt_trackers") = 4
      AND "models"."bt_v1_infohash" ~ '^[0-9a-f]{40}$'
      AND "models"."bt_piece_length" BETWEEN 1048576 AND 67108864 AND ("models"."bt_piece_length" & ("models"."bt_piece_length" - 1)) = 0
      AND cardinality("models"."bt_trackers") <= 4 AND array_position("models"."bt_trackers", NULL) IS NULL
      AND array_to_string("models"."bt_trackers", ' ') ~ '^((udp|https?)://([a-z0-9-]{1,63}[.])+[a-z]{2,63}(:[0-9]{1,5})?/announce( |$))*$'
    ));--> statement-breakpoint
-- Runs after check_swarm, by name. A new or cleared swarm never keeps old details.
CREATE FUNCTION public.clear_swarm() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.bt_v1_infohash:=NULL;
  NEW.bt_piece_length:=NULL;
  NEW.bt_trackers:=NULL;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.clear_swarm() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER clear_swarm BEFORE UPDATE ON models FOR EACH ROW
WHEN (OLD.bt_v2_infohash IS DISTINCT FROM NEW.bt_v2_infohash) EXECUTE FUNCTION clear_swarm();
--> statement-breakpoint
CREATE FUNCTION public.publish_shared_swarm(target uuid,v2 text,v1 text,piece integer,urls text[]) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, public, pg_temp AS $$
BEGIN
  IF v2 IS NULL OR NOT publish_swarm(target,v2) THEN RETURN false; END IF;
  UPDATE models m SET bt_v1_infohash=v1,bt_piece_length=piece,bt_trackers=urls FROM model_snapshots s
    WHERE s.id=target AND s.model_id=m.id AND m.bt_v2_infohash=v2;
  RETURN FOUND;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.publish_shared_swarm(uuid,text,text,integer,text[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.publish_shared_swarm(uuid,text,text,integer,text[]) TO weight_index_verifier;
