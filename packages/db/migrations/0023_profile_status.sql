-- A signed request also carries the current private revision. A delayed opt-in
-- cannot undo a later opt-out, even if that opt-in has never reached the API.
CREATE OR REPLACE FUNCTION public.profile_setting(actor text, expected uuid, visible boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, public, pg_temp AS $$
DECLARE who uuid; prefs profile_settings%ROWTYPE;
BEGIN
  -- First use still has to serialize creation against suspension and changes.
  IF visible IS NULL THEN
    SELECT p.* INTO prefs FROM profile_settings p JOIN nodes n ON n.id=p.node_id
      WHERE n.ed25519_public_key=actor AND n.status='active';
    IF FOUND THEN RETURN jsonb_build_object('revision',prefs.revision,'profile_id',prefs.profile_id); END IF;
  END IF;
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
