-- A signed request also carries the current private revision. A delayed opt-in
-- cannot undo a later opt-out, even if that opt-in has never reached the API.
CREATE FUNCTION public.profile_setting(actor text, expected uuid, visible boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, public, pg_temp AS $$
DECLARE who uuid; prefs profile_settings%ROWTYPE;
BEGIN
  SELECT id INTO who FROM nodes WHERE ed25519_public_key=actor AND status='active' FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"error":"unauthenticated"}'; END IF;
  INSERT INTO profile_settings(node_id) VALUES(who) ON CONFLICT DO NOTHING;
  SELECT * INTO STRICT prefs FROM profile_settings WHERE node_id=who;
  IF visible IS NOT NULL THEN
    IF expected IS DISTINCT FROM prefs.revision THEN RETURN '{"error":"profile_changed"}'; END IF;
    UPDATE profile_settings SET revision=gen_random_uuid(),
      profile_id=CASE WHEN visible THEN coalesce(profile_id,gen_random_uuid()) END,
      visible_since=CASE WHEN visible THEN coalesce(visible_since,clock_timestamp()) END
      WHERE node_id=who RETURNING * INTO prefs;
  END IF;
  RETURN jsonb_build_object('revision',prefs.revision,'profile_id',prefs.profile_id);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.profile_setting(text,uuid,boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.profile_setting(text,uuid,boolean) TO weight_index_app;
--> statement-breakpoint
CREATE FUNCTION public.reset_profile() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog, public, pg_temp AS $$
BEGIN
  DELETE FROM profile_settings WHERE node_id=NEW.id;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.reset_profile() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER hide_inactive_profile AFTER UPDATE OF status ON nodes FOR EACH ROW
WHEN (NEW.status<>'active') EXECUTE FUNCTION reset_profile();
--> statement-breakpoint
-- Compute events from current evidence, without persisting a second history.
-- Suppress the entire revision if any required pass predates consent.
CREATE FUNCTION public.recent_activity(target uuid)
RETURNS TABLE(profile_id uuid, hf_repo_id text, verified_day text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog, public, pg_temp AS $$
  SELECT p.profile_id, m.hf_repo_id,
    to_char(max(last_pass.responded_at) AT TIME ZONE 'UTC','YYYY-MM-DD') AS verified_day
  FROM profile_settings p
  JOIN complete_nodes c ON c.node_id=p.node_id
  JOIN model_snapshots s ON s.id=c.snapshot_id AND s.sealed_at IS NOT NULL
  JOIN models m ON m.id=s.model_id AND m.current_hf_commit_sha=s.hf_commit_sha
  JOIN model_files f ON f.snapshot_id=s.id AND f.size_bytes>0
  CROSS JOIN LATERAL (
    SELECT issued_at,responded_at FROM verification_challenges v
    WHERE v.file_id=f.id AND v.node_id=p.node_id AND v.status='passed'
      AND v.issued_at IS NOT NULL
    ORDER BY issued_at DESC LIMIT 1
  ) last_pass
  WHERE p.profile_id IS NOT NULL AND (target IS NULL OR p.profile_id=target)
  GROUP BY p.profile_id,p.visible_since,m.hf_repo_id
  HAVING min(last_pass.issued_at)>p.visible_since
  ORDER BY verified_day DESC, p.profile_id, m.hf_repo_id
  LIMIT 20
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.recent_activity(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.recent_activity(uuid) TO weight_index_app;
