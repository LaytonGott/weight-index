-- A swarm and its opt-ins belong to one exact commit and license.
CREATE FUNCTION guard_swarm() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF TG_OP = 'UPDATE' AND
     (OLD.current_hf_commit_sha, OLD.license_name, OLD.license_type, OLD.redistribution_allowed)
     IS DISTINCT FROM
     (NEW.current_hf_commit_sha, NEW.license_name, NEW.license_type, NEW.redistribution_allowed)
  THEN
    NEW.bt_v2_infohash := NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.bt_v2_infohash IS DISTINCT FROM NEW.bt_v2_infohash THEN
    NEW.active_seeders := 0;
    UPDATE node_backups b SET is_seeding = false
    FROM model_files f JOIN model_snapshots s ON s.id = f.snapshot_id
    WHERE b.file_id = f.id AND s.model_id = OLD.id AND b.is_seeding;
  END IF;
  IF NEW.bt_v2_infohash IS NOT NULL AND NOT EXISTS (
    SELECT FROM model_snapshots s WHERE s.model_id = NEW.id
      AND s.hf_commit_sha = NEW.current_hf_commit_sha AND s.sealed_at IS NOT NULL
      AND s.license_type = NEW.license_type AND s.license_name = NEW.license_name
  ) THEN RAISE EXCEPTION 'missing matching sealed snapshot'; END IF;
  RETURN NEW;
END $body$;
--> statement-breakpoint
CREATE TRIGGER check_swarm BEFORE INSERT OR UPDATE ON models
FOR EACH ROW EXECUTE FUNCTION guard_swarm();
--> statement-breakpoint
CREATE FUNCTION guard_seeding() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  PERFORM m.id FROM models m
    JOIN model_snapshots s ON s.model_id = m.id AND s.hf_commit_sha = m.current_hf_commit_sha
    JOIN model_files f ON f.snapshot_id = s.id
    WHERE f.id = NEW.file_id AND m.redistribution_allowed AND m.bt_v2_infohash IS NOT NULL
    FOR SHARE OF m;
  IF NOT FOUND THEN RAISE EXCEPTION 'seeding unavailable'; END IF;
  RETURN NEW;
END $body$;
--> statement-breakpoint
CREATE TRIGGER check_seeding BEFORE INSERT OR UPDATE ON node_backups
FOR EACH ROW WHEN (NEW.is_seeding) EXECUTE FUNCTION guard_seeding();
