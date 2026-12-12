-- Allow only the trusted offline role to publish after checking local metadata.
CREATE VIEW public.publishable_snapshots AS
SELECT s.id AS snapshot_id,m.hf_repo_id FROM models m JOIN model_snapshots s
  ON s.model_id=m.id AND s.hf_commit_sha=m.current_hf_commit_sha
WHERE m.redistribution_allowed AND s.sealed_at IS NOT NULL
  AND s.license_type=m.license_type AND s.license_name=m.license_name;
--> statement-breakpoint
GRANT SELECT ON public.publishable_snapshots TO weight_index_verifier;
--> statement-breakpoint
CREATE FUNCTION public.publish_swarm(target uuid, candidate text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE models m SET bt_v2_infohash=candidate FROM model_snapshots s
    WHERE s.id=target AND s.model_id=m.id AND s.hf_commit_sha=m.current_hf_commit_sha
      AND s.sealed_at IS NOT NULL AND m.redistribution_allowed
      AND s.license_type=m.license_type AND s.license_name=m.license_name
      AND (candidate IS NULL OR m.bt_v2_infohash IS NULL OR m.bt_v2_infohash=candidate);
  RETURN FOUND;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.publish_swarm(uuid,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.publish_swarm(uuid,text) TO weight_index_verifier;
--> statement-breakpoint
-- Proof-only updates never acquire the model lock after the backup row lock.
DROP TRIGGER check_seeding ON node_backups;
--> statement-breakpoint
CREATE TRIGGER check_seeding BEFORE INSERT OR UPDATE OF is_seeding,node_id,file_id ON node_backups
FOR EACH ROW WHEN (NEW.is_seeding) EXECUTE FUNCTION guard_seeding();
--> statement-breakpoint
CREATE FUNCTION public.invalidate_reports() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME='models' THEN
    DELETE FROM seeding_leases l USING model_snapshots s WHERE s.model_id=NEW.id AND s.id=l.snapshot_id;
  ELSE
    UPDATE node_backups SET is_seeding=false WHERE node_id=NEW.id AND is_seeding;
    DELETE FROM seeding_leases WHERE node_id=NEW.id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.invalidate_reports() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER revoke_swarm_reports AFTER UPDATE ON models FOR EACH ROW
WHEN (OLD.bt_v2_infohash IS DISTINCT FROM NEW.bt_v2_infohash) EXECUTE FUNCTION invalidate_reports();
--> statement-breakpoint
CREATE TRIGGER revoke_node_reports AFTER UPDATE OF status ON nodes FOR EACH ROW
WHEN (NEW.status<>'active') EXECUTE FUNCTION invalidate_reports();
--> statement-breakpoint
CREATE VIEW public.live_seeders AS
SELECT l.snapshot_id,count(*)::int AS active_seeders FROM seeding_leases l
JOIN complete_nodes c USING (snapshot_id,node_id)
JOIN publishable_snapshots p USING (snapshot_id)
JOIN models m ON m.hf_repo_id=p.hf_repo_id AND m.bt_v2_infohash=l.infohash
WHERE l.reported_at<=statement_timestamp() AND l.expires_at>statement_timestamp()
GROUP BY l.snapshot_id;
--> statement-breakpoint
GRANT SELECT ON public.live_seeders TO weight_index_app;
--> statement-breakpoint
CREATE FUNCTION public.seeding_report(actor text,target uuid,swarm text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, public, pg_temp AS $$
DECLARE who uuid; published text; moment timestamptz;
BEGIN
  SELECT id INTO who FROM nodes WHERE ed25519_public_key=actor AND status='active' FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"error":"unauthenticated"}'; END IF;
  SELECT m.bt_v2_infohash INTO published FROM models m JOIN model_snapshots s ON s.model_id=m.id
    WHERE s.id=target AND s.hf_commit_sha=m.current_hf_commit_sha AND s.sealed_at IS NOT NULL
      AND m.redistribution_allowed AND s.license_type=m.license_type AND s.license_name=m.license_name
    FOR SHARE OF m;
  IF swarm IS NULL THEN
    UPDATE node_backups b SET is_seeding=false FROM model_files f
      WHERE b.file_id=f.id AND f.snapshot_id=target AND b.node_id=who AND b.is_seeding;
    DELETE FROM seeding_leases WHERE node_id=who AND snapshot_id=target;
    RETURN jsonb_build_object('snapshot_id',target,'reporting',false);
  END IF;
  IF published IS NULL OR published<>swarm THEN RETURN '{"error":"seeding_unavailable"}'; END IF;
  IF NOT EXISTS (SELECT FROM complete_nodes WHERE node_id=who AND snapshot_id=target)
    THEN RETURN '{"error":"verification_required"}'; END IF;
  UPDATE node_backups b SET is_seeding=true FROM model_files f
    WHERE b.file_id=f.id AND f.snapshot_id=target AND b.node_id=who AND NOT b.is_seeding;
  moment:=clock_timestamp();
  INSERT INTO seeding_leases(node_id,snapshot_id,infohash,reported_at,expires_at)
    VALUES(who,target,published,moment,moment+interval '1 hour')
    ON CONFLICT(node_id,snapshot_id) DO UPDATE SET infohash=excluded.infohash,
      reported_at=excluded.reported_at,expires_at=excluded.expires_at;
  RETURN jsonb_build_object('snapshot_id',target,'reporting',true,'expires_at',moment+interval '1 hour');
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.seeding_report(text,uuid,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.seeding_report(text,uuid,text) TO weight_index_app;
