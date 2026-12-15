ALTER TABLE "node_backups" ADD COLUMN "withdrawn_at" timestamp with time zone;--> statement-breakpoint
-- A withdrawal ends the evidence of every earlier proof for that file. Only a
-- challenge issued after the withdrawal can count the copy again.
CREATE OR REPLACE VIEW public.complete_nodes AS
WITH latest AS (
  SELECT DISTINCT ON (node_id, file_id) node_id, file_id, status, issued_at, responded_at
  FROM verification_challenges
  WHERE issued_at > statement_timestamp() - interval '30 days' - interval '10 minutes'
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
    AND (b.withdrawn_at IS NULL OR l.issued_at > b.withdrawn_at)
  GROUP BY f.snapshot_id, l.node_id, r.files
  HAVING count(*) = r.files
)
SELECT snapshot_id,node_id FROM complete;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.committed_files(who uuid, moment timestamptz)
RETURNS TABLE(file_id uuid,size_bytes bigint) LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT f.id,f.size_bytes FROM node_backups b JOIN model_files f ON f.id=b.file_id
    JOIN LATERAL (
      SELECT status,issued_at,responded_at,expires_at FROM verification_challenges
      WHERE node_id=who AND file_id=b.file_id AND issued_at IS NOT NULL
      ORDER BY issued_at DESC,(status='passed') ASC LIMIT 1
    ) p ON true
    WHERE b.node_id=who AND (b.withdrawn_at IS NULL OR p.issued_at>b.withdrawn_at)
      AND ((p.status='issued' AND p.expires_at>moment)
        OR (p.status='passed' AND p.responded_at>moment-interval '30 days'))
  UNION
  SELECT f.id,f.size_bytes FROM reservations r JOIN model_files f ON f.snapshot_id=r.snapshot_id
    WHERE r.node_id=who AND r.expires_at>moment
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.issue_challenge(actor text, target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  owner_id uuid;
  capacity bigint;
  bytes_needed bigint;
  chosen verification_challenges%ROWTYPE;
  moment timestamptz;
  since timestamptz;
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
  -- Proofs issued before a withdrawal belong to a deleted copy.
  since := coalesce((SELECT withdrawn_at FROM node_backups
    WHERE node_id = owner_id AND file_id = target), '-infinity');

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

  -- Only a still-valid latest pass can be reused when resuming a partial run.
  IF (SELECT status = 'passed' AND responded_at > moment - interval '168 hours' AND issued_at > since
      FROM verification_challenges WHERE node_id = owner_id AND file_id = target
        AND issued_at IS NOT NULL ORDER BY issued_at DESC, (status='passed') ASC LIMIT 1)
  THEN RETURN '{"error":"recent_pass"}'; END IF;

  IF capacity IS NULL OR bytes_needed + (
    SELECT coalesce(sum(size_bytes),0) FROM committed_files(owner_id,moment) WHERE file_id <> target
  ) > capacity THEN RETURN '{"error":"insufficient_capacity"}'; END IF;

  IF NOT EXISTS (SELECT FROM verification_challenges WHERE file_id = target AND node_id = owner_id
      AND status = 'passed' AND responded_at > moment - interval '30 days' AND issued_at > since) THEN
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
--> statement-breakpoint
-- list: the key's own committed snapshots, most widely held first.
-- withdraw: the key deleted its copy. Counts, plans and seeding reports end now.
CREATE FUNCTION public.backup_action(actor text, action text, target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who uuid;
  budget bigint;
  moment timestamptz;
  plans_ended int;
  files_ended int;
  listing jsonb;
BEGIN
  SELECT id,capacity_bytes INTO who,budget FROM nodes
    WHERE ed25519_public_key=actor AND status='active' FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"error":"unauthenticated"}'; END IF;
  moment:=clock_timestamp();
  IF action='list' THEN
    WITH used AS MATERIALIZED (SELECT * FROM committed_files(who,moment)),
    evidence AS MATERIALIZED (SELECT snapshot_id,node_id FROM complete_nodes),
    coverage AS (
      SELECT snapshot_id,count(*)::int AS copies,bool_or(node_id=who) AS complete
      FROM evidence GROUP BY snapshot_id
    ),
    mine AS (
      SELECT f.snapshot_id,sum(u.size_bytes) AS bytes FROM used u
      JOIN model_files f ON f.id=u.file_id GROUP BY f.snapshot_id
    ),
    held AS (
      SELECT mine.snapshot_id,m.hf_repo_id,mine.bytes,total.bytes AS total,
        coalesce(c.copies,0) AS copies,coalesce(c.complete,false) AS complete,
        s.hf_commit_sha=m.current_hf_commit_sha AS current,
        EXISTS (SELECT FROM reservations r WHERE r.node_id=who AND r.snapshot_id=mine.snapshot_id
          AND r.expires_at>moment) AS planned
      FROM mine JOIN model_snapshots s ON s.id=mine.snapshot_id JOIN models m ON m.id=s.model_id
      JOIN LATERAL (SELECT sum(size_bytes) AS bytes FROM model_files WHERE snapshot_id=s.id) total ON true
      LEFT JOIN coverage c ON c.snapshot_id=mine.snapshot_id
    ),
    shown AS (
      SELECT * FROM held ORDER BY copies DESC,bytes DESC,snapshot_id LIMIT 200
    )
    SELECT jsonb_build_object(
      'capacity_bytes',budget::text,
      'committed_bytes',(SELECT coalesce(sum(size_bytes),0) FROM used)::text,
      'total_holdings',(SELECT count(*) FROM held),
      'holdings',coalesce((SELECT jsonb_agg(jsonb_build_object('snapshot_id',snapshot_id,
        'hf_repo_id',hf_repo_id,'committed_bytes',bytes::text,'total_bytes',total::text,
        'verified_copies',copies,'complete',complete,'current',current,'planned',planned)
        ORDER BY copies DESC,bytes DESC,snapshot_id) FROM shown),'[]')) INTO listing;
    RETURN listing;
  ELSIF action='withdraw' THEN
    -- An open challenge may still be answered from the old copy. Let it settle first.
    IF EXISTS (SELECT FROM verification_challenges c JOIN model_files f ON f.id=c.file_id
      WHERE c.node_id=who AND f.snapshot_id=target AND c.status='issued' AND c.expires_at>moment)
      THEN RETURN '{"error":"challenge_open"}'; END IF;
    DELETE FROM reservations WHERE node_id=who AND snapshot_id=target;
    GET DIAGNOSTICS plans_ended = ROW_COUNT;
    UPDATE node_backups b SET withdrawn_at=moment,is_seeding=false FROM model_files f
      WHERE b.file_id=f.id AND f.snapshot_id=target AND b.node_id=who;
    GET DIAGNOSTICS files_ended = ROW_COUNT;
    DELETE FROM seeding_leases WHERE node_id=who AND snapshot_id=target;
    IF plans_ended+files_ended=0 THEN RETURN '{"error":"backup_not_found"}'; END IF;
    RETURN jsonb_build_object('withdrawn',target);
  END IF;
  RAISE EXCEPTION 'invalid backup action';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.backup_action(text,text,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.backup_action(text,text,uuid) TO weight_index_app;
