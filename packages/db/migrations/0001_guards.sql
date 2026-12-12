-- Serialize file writes with sealing, including moves between snapshots.
CREATE FUNCTION guard_snapshot() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF OLD.sealed_at IS NOT NULL THEN
    RAISE EXCEPTION 'sealed snapshot';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.sealed_at IS NOT NULL AND NOT EXISTS (
    SELECT FROM model_files WHERE snapshot_id = NEW.id AND size_bytes > 0
  ) THEN
    RAISE EXCEPTION 'empty snapshot';
  END IF;
  RETURN NEW;
END $body$;
--> statement-breakpoint
CREATE TRIGGER freeze_snapshot BEFORE INSERT OR UPDATE OR DELETE ON model_snapshots
FOR EACH ROW EXECUTE FUNCTION guard_snapshot();
--> statement-breakpoint
CREATE FUNCTION guard_file() RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE parent record;
BEGIN
  FOR parent IN
    SELECT sealed_at FROM model_snapshots
    WHERE id IN (OLD.snapshot_id, NEW.snapshot_id) ORDER BY id FOR UPDATE
  LOOP
    IF parent.sealed_at IS NOT NULL THEN RAISE EXCEPTION 'sealed snapshot'; END IF;
  END LOOP;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $body$;
--> statement-breakpoint
CREATE TRIGGER freeze_file BEFORE INSERT OR UPDATE OR DELETE ON model_files
FOR EACH ROW EXECUTE FUNCTION guard_file();
--> statement-breakpoint
CREATE FUNCTION guard_challenge() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF NOT EXISTS (
    SELECT FROM model_files f JOIN model_snapshots s ON s.id = f.snapshot_id
    WHERE f.id = NEW.file_id AND s.sealed_at IS NOT NULL
      AND NEW.length >= least(4096, f.size_bytes)
      AND NEW."offset" <= f.size_bytes - NEW.length
  ) THEN RAISE EXCEPTION 'invalid challenge range'; END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('banked', 'issued', 'unverifiable') THEN
      RAISE EXCEPTION 'challenge was never issued';
    END IF;
  ELSE
    IF (OLD.id, OLD.file_id, OLD."offset", OLD.length, OLD.nonce, OLD.expected_digest, OLD.reference_source)
       IS DISTINCT FROM
       (NEW.id, NEW.file_id, NEW."offset", NEW.length, NEW.nonce, NEW.expected_digest, NEW.reference_source)
    THEN RAISE EXCEPTION 'immutable challenge'; END IF;
    IF OLD.status = 'banked' AND NEW.status = 'issued' THEN RETURN NEW; END IF;
    IF OLD.status <> 'issued' OR NEW.status NOT IN ('passed', 'failed', 'expired')
       OR (OLD.node_id, OLD.issued_at, OLD.expires_at)
          IS DISTINCT FROM (NEW.node_id, NEW.issued_at, NEW.expires_at)
    THEN RAISE EXCEPTION 'invalid challenge transition'; END IF;
  END IF;
  RETURN NEW;
END $body$;
--> statement-breakpoint
CREATE TRIGGER check_challenge BEFORE INSERT OR UPDATE ON verification_challenges
FOR EACH ROW EXECUTE FUNCTION guard_challenge();