ALTER FUNCTION public.guard_challenge() SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.stamp_challenge() SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.guard_file() SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.guard_snapshot() SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.guard_seeding() SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.guard_swarm() SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.validate_checksum() SET search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.issue_challenge(actor text, target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  owner_id uuid;
  capacity bigint;
  bytes_needed bigint;
  chosen verification_challenges%ROWTYPE;
  moment timestamptz;
BEGIN
  SELECT id, capacity_bytes INTO owner_id, capacity FROM nodes
    WHERE ed25519_public_key = actor AND status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"error":"unauthenticated"}'; END IF;

  -- Serialize reserve decisions across keys. No other file is locked.
  SELECT f.size_bytes INTO bytes_needed FROM model_files f
    JOIN model_snapshots s ON s.id = f.snapshot_id
    WHERE f.id = target AND s.sealed_at IS NOT NULL AND f.size_bytes BETWEEN 1 AND 9007199254740991
    FOR NO KEY UPDATE OF f;
  IF NOT FOUND THEN RETURN '{"error":"file_not_found"}'; END IF;
  moment := clock_timestamp();

  WITH overdue AS (
    UPDATE verification_challenges SET status = 'expired'
    WHERE node_id = owner_id AND status = 'issued' AND expires_at <= moment
    RETURNING file_id, expires_at
  )
  UPDATE node_backups b SET status = 'failed', last_failed_at = overdue.expires_at,
    consecutive_failures = consecutive_failures + 1 FROM overdue
    WHERE b.node_id = owner_id AND b.file_id = overdue.file_id;

  IF EXISTS (SELECT FROM verification_challenges WHERE node_id = owner_id
    AND file_id = target AND status = 'issued')
  THEN RETURN '{"error":"challenge_open"}'; END IF;

  IF (SELECT count(*) FROM verification_challenges WHERE node_id = owner_id
        AND (status = 'issued' OR (status IN ('expired','failed')
          AND coalesce(responded_at,expires_at) > moment - interval '1 hour'))) >= 4
    OR EXISTS (SELECT FROM verification_challenges WHERE node_id = owner_id
      AND file_id = target AND issued_at > moment - interval '10 minutes')
    OR EXISTS (SELECT FROM node_backups WHERE node_id = owner_id AND file_id = target
      AND consecutive_failures > 0 AND last_failed_at >
        moment - interval '10 minutes' * (1 << least(consecutive_failures - 1, 6)))
  THEN RETURN '{"error":"rate_limited"}'; END IF;

  IF capacity IS NULL OR bytes_needed + (
    SELECT coalesce(sum(f.size_bytes),0) FROM node_backups b JOIN model_files f ON f.id = b.file_id
    WHERE b.node_id = owner_id AND b.file_id <> target AND (b.status = 'claimed'
      OR (b.status = 'verified' AND b.last_passed_at > moment - interval '30 days'))
  ) > capacity THEN RETURN '{"error":"insufficient_capacity"}'; END IF;

  IF NOT EXISTS (SELECT FROM verification_challenges WHERE file_id = target AND node_id = owner_id
      AND status = 'passed' AND responded_at > moment - interval '30 days') THEN
    IF (SELECT count(*) FROM verification_challenges WHERE file_id = target
      AND issued_at > moment - interval '10 minutes') >= 8
    THEN RETURN '{"error":"rate_limited"}'; END IF;

    -- Once there is a recent holder, preserve one draw for renewal.
    IF NOT EXISTS (SELECT FROM verification_challenges WHERE file_id = target AND status = 'banked' OFFSET 1)
      AND EXISTS (SELECT FROM verification_challenges WHERE file_id = target
        AND status = 'passed' AND responded_at > moment - interval '30 days')
    THEN RETURN '{"error":"no_trusted_reference"}'; END IF;
  END IF;

  SELECT * INTO chosen FROM verification_challenges
    WHERE file_id = target AND status = 'banked' AND reference_source = 'precomputed'
      AND expected_digest IS NOT NULL
    ORDER BY gen_random_uuid() LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN '{"error":"no_trusted_reference"}'; END IF;

  INSERT INTO node_backups (node_id, file_id) VALUES (owner_id, target)
    ON CONFLICT (node_id, file_id) DO UPDATE SET status = 'claimed';
  UPDATE verification_challenges SET node_id = owner_id, status = 'issued'
    WHERE id = chosen.id RETURNING * INTO chosen;
  RETURN jsonb_build_object('challenge_id', chosen.id, 'file_id', chosen.file_id,
    'offset', chosen."offset", 'length', chosen.length, 'nonce', chosen.nonce,
    'expires_at', chosen.expires_at);
END $fn$;
