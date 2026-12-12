CREATE FUNCTION reject_history_change() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  RAISE EXCEPTION 'protected registry history';
END $body$;
--> statement-breakpoint
CREATE TRIGGER freeze_repo BEFORE UPDATE ON models
FOR EACH ROW WHEN (OLD.hf_repo_id IS DISTINCT FROM NEW.hf_repo_id)
EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER freeze_node_identity BEFORE UPDATE ON nodes
FOR EACH ROW WHEN (OLD.github_handle IS DISTINCT FROM NEW.github_handle
  OR OLD.ed25519_public_key IS DISTINCT FROM NEW.ed25519_public_key)
EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER retain_proofs BEFORE DELETE ON verification_challenges
FOR EACH ROW EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER freeze_checksum BEFORE UPDATE OR DELETE ON file_checksums
FOR EACH ROW EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER protect_history BEFORE TRUNCATE ON model_files
FOR EACH STATEMENT EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER protect_history BEFORE TRUNCATE ON model_snapshots
FOR EACH STATEMENT EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER protect_history BEFORE TRUNCATE ON verification_challenges
FOR EACH STATEMENT EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER protect_history BEFORE TRUNCATE ON file_checksums
FOR EACH STATEMENT EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE FUNCTION validate_checksum() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF NOT EXISTS (
    SELECT FROM model_files f JOIN model_snapshots s ON f.snapshot_id = s.id
    WHERE f.id = NEW.file_id AND s.sealed_at IS NOT NULL AND NOT f.is_lfs AND f.sha256 IS NULL
  ) THEN RAISE EXCEPTION 'ineligible file'; END IF;
  RETURN NEW;
END $body$;
--> statement-breakpoint
CREATE TRIGGER check_checksum BEFORE INSERT ON file_checksums
FOR EACH ROW EXECUTE FUNCTION validate_checksum();
--> statement-breakpoint
-- Runs after check_challenge. Transaction start time can predate a deadline.
CREATE FUNCTION stamp_challenge() RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE moment timestamptz := clock_timestamp();
BEGIN
  IF NEW.status = 'issued' THEN
    NEW.issued_at := moment;
    NEW.expires_at := moment + interval '10 minutes';
  ELSIF NEW.status IN ('passed', 'failed') THEN
    IF NEW.responded_at IS NOT NULL THEN RAISE EXCEPTION 'database sets response time'; END IF;
    IF moment >= NEW.expires_at THEN RAISE EXCEPTION 'challenge expired'; END IF;
    NEW.responded_at := moment;
  ELSIF NEW.status = 'expired' AND moment < NEW.expires_at THEN
    RAISE EXCEPTION 'challenge still open';
  END IF;
  RETURN NEW;
END $body$;
--> statement-breakpoint
CREATE TRIGGER stamp_challenge BEFORE INSERT OR UPDATE ON verification_challenges
FOR EACH ROW EXECUTE FUNCTION stamp_challenge();
--> statement-breakpoint
-- Use evidence, never the denormalized status on a claim. Break timestamp ties
-- conservatively so an open or failed challenge wins over a pass.
CREATE VIEW verified_backup_counts AS
WITH latest AS (
  SELECT DISTINCT ON (node_id, file_id) node_id, file_id, status, responded_at
  FROM verification_challenges
  WHERE issued_at IS NOT NULL
  ORDER BY node_id, file_id, issued_at DESC, (status = 'passed') ASC
), required AS (
  SELECT snapshot_id, count(*) AS files FROM model_files
  WHERE size_bytes > 0 GROUP BY snapshot_id
), complete AS (
  SELECT f.snapshot_id, l.node_id
  FROM latest l
  JOIN nodes n ON n.id = l.node_id AND n.status = 'active'
  JOIN node_backups b ON b.node_id = n.id AND b.file_id = l.file_id
  JOIN model_files f ON f.id = l.file_id AND f.size_bytes > 0
  JOIN required r ON r.snapshot_id = f.snapshot_id
  WHERE l.status = 'passed' AND l.responded_at > statement_timestamp() - interval '30 days'
  GROUP BY f.snapshot_id, l.node_id, r.files
  HAVING count(*) = r.files
)
SELECT s.id AS snapshot_id, count(c.node_id) AS verified_backup_count
FROM model_snapshots s LEFT JOIN complete c ON c.snapshot_id = s.id
WHERE s.sealed_at IS NOT NULL GROUP BY s.id;
