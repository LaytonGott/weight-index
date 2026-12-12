-- Keep node-level evidence private. Only aggregated counts are public.
CREATE VIEW public.complete_nodes AS
WITH latest AS (
  SELECT DISTINCT ON (node_id, file_id) node_id, file_id, status, responded_at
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
  GROUP BY f.snapshot_id, l.node_id, r.files
  HAVING count(*) = r.files
)
SELECT snapshot_id,node_id FROM complete;
--> statement-breakpoint
CREATE OR REPLACE VIEW public.verified_backup_counts AS
SELECT s.id AS snapshot_id,count(c.node_id) AS verified_backup_count
FROM model_snapshots s LEFT JOIN complete_nodes c ON c.snapshot_id=s.id
WHERE s.sealed_at IS NOT NULL GROUP BY s.id;
--> statement-breakpoint
-- Count a file once even while converting a plan into a verified copy.
CREATE FUNCTION public.committed_files(who uuid, moment timestamptz)
RETURNS TABLE(file_id uuid,size_bytes bigint) LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT f.id,f.size_bytes FROM node_backups b JOIN model_files f ON f.id=b.file_id
    JOIN LATERAL (
      SELECT status,responded_at,expires_at FROM verification_challenges
      WHERE node_id=who AND file_id=b.file_id AND issued_at IS NOT NULL
      ORDER BY issued_at DESC,(status='passed') ASC LIMIT 1
    ) p ON true
    WHERE b.node_id=who AND ((p.status='issued' AND p.expires_at>moment)
      OR (p.status='passed' AND p.responded_at>moment-interval '30 days'))
  UNION
  SELECT f.id,f.size_bytes FROM reservations r JOIN model_files f ON f.snapshot_id=r.snapshot_id
    WHERE r.node_id=who AND r.expires_at>moment
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.committed_files(uuid,timestamptz) FROM PUBLIC;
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

  -- Only a still-valid latest pass can be reused when resuming a partial run.
  IF (SELECT status = 'passed' AND responded_at > moment - interval '168 hours'
      FROM verification_challenges WHERE node_id = owner_id AND file_id = target
        AND issued_at IS NOT NULL ORDER BY issued_at DESC, (status='passed') ASC LIMIT 1)
  THEN RETURN '{"error":"recent_pass"}'; END IF;

  IF capacity IS NULL OR bytes_needed + (
    SELECT coalesce(sum(size_bytes),0) FROM committed_files(owner_id,moment) WHERE file_id <> target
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
--> statement-breakpoint
CREATE FUNCTION public.trim_reservations() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME='models' THEN
    DELETE FROM reservations r USING model_snapshots s
      WHERE r.snapshot_id=s.id AND s.model_id=NEW.id;
  ELSIF NEW.status <> 'active' OR NEW.capacity_bytes <
    (SELECT coalesce(sum(size_bytes),0) FROM committed_files(NEW.id,clock_timestamp()))
  THEN DELETE FROM reservations WHERE node_id=NEW.id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.trim_reservations() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER cancel_old_revision AFTER UPDATE OF current_hf_commit_sha ON models
FOR EACH ROW WHEN (OLD.current_hf_commit_sha IS DISTINCT FROM NEW.current_hf_commit_sha)
EXECUTE FUNCTION public.trim_reservations();
--> statement-breakpoint
CREATE TRIGGER cancel_unfunded AFTER UPDATE OF capacity_bytes,status ON nodes
FOR EACH ROW WHEN (NEW.status <> 'active' OR NEW.capacity_bytes < OLD.capacity_bytes)
EXECUTE FUNCTION public.trim_reservations();
--> statement-breakpoint
-- The score rewards deficits first. Near-expiry holds carry less weight.
CREATE FUNCTION public.fitting_snapshots(who uuid, budget bigint, moment timestamptz)
RETURNS TABLE(snapshot_id uuid,hf_repo_id text,total_bytes numeric,additional_bytes numeric,
  verified_copies int,pending int,pressure numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  WITH used AS MATERIALIZED (SELECT * FROM committed_files(who,moment)),
  plans AS (
    SELECT r.snapshot_id,count(*)::int AS pending,
      sum(least(1,extract(epoch FROM r.expires_at-moment)/21600)) AS pressure
    FROM reservations r WHERE r.expires_at>moment AND NOT EXISTS
      (SELECT FROM complete_nodes v WHERE v.node_id=r.node_id AND v.snapshot_id=r.snapshot_id)
    GROUP BY r.snapshot_id
  )
  SELECT s.id,m.hf_repo_id,files.total,files.needed,v.verified_backup_count::int,
    coalesce(p.pending,0),coalesce(p.pressure,0)
  FROM models m JOIN model_snapshots s ON s.model_id=m.id AND s.hf_commit_sha=m.current_hf_commit_sha
  JOIN verified_backup_counts v ON v.snapshot_id=s.id
  LEFT JOIN plans p ON p.snapshot_id=s.id
  JOIN LATERAL (
    SELECT sum(f.size_bytes) AS total,coalesce(sum(f.size_bytes) FILTER (WHERE u.file_id IS NULL),0) AS needed
    FROM model_files f LEFT JOIN used u ON u.file_id=f.id LEFT JOIN file_checksums h ON h.file_id=f.id
    WHERE f.snapshot_id=s.id
    HAVING count(*) BETWEEN 1 AND 10000 AND bool_and(coalesce(f.sha256,h.sha256) IS NOT NULL)
      AND bool_and(f.size_bytes=0 OR u.file_id IS NOT NULL OR (
        SELECT count(*) FROM (SELECT FROM verification_challenges c WHERE c.file_id=f.id
          AND c.status='banked' LIMIT 2) available
      ) > CASE WHEN EXISTS (SELECT FROM verification_challenges c WHERE c.file_id=f.id
        AND c.status='passed' AND c.responded_at>moment-interval '30 days') THEN 1 ELSE 0 END)
  ) files ON files.total>0
  WHERE s.sealed_at IS NOT NULL AND v.verified_backup_count+coalesce(p.pending,0)<3
    AND files.needed+coalesce((SELECT sum(size_bytes) FROM used),0)<=budget
    AND NOT EXISTS (SELECT FROM complete_nodes v2 WHERE v2.snapshot_id=s.id AND v2.node_id=who)
    AND NOT EXISTS (SELECT FROM reservations r WHERE r.snapshot_id=s.id AND r.node_id=who AND r.expires_at>moment)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.fitting_snapshots(uuid,bigint,timestamptz) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.assignment(actor text,action text,target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who uuid;
  budget bigint;
  moment timestamptz;
  item reservations%ROWTYPE;
  choices jsonb;
  held jsonb;
BEGIN
  SELECT id,capacity_bytes INTO who,budget FROM nodes
    WHERE ed25519_public_key=actor AND status='active' FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"error":"unauthenticated"}'; END IF;
  IF action='reserve' THEN
    -- Serialize contenders for the last planned copy and pin the upstream commit.
    PERFORM FROM model_snapshots s JOIN models m ON m.id=s.model_id
      WHERE s.id=target AND s.sealed_at IS NOT NULL AND s.hf_commit_sha=m.current_hf_commit_sha
      FOR SHARE OF m FOR NO KEY UPDATE OF s;
    IF NOT FOUND THEN RETURN '{"error":"snapshot_not_found"}'; END IF;
  END IF;
  moment:=clock_timestamp();
  DELETE FROM reservations r WHERE r.node_id=who AND (r.expires_at<=moment OR EXISTS
    (SELECT FROM complete_nodes v WHERE v.node_id=who AND v.snapshot_id=r.snapshot_id));

  IF action='release' THEN
    DELETE FROM reservations WHERE id=target AND node_id=who;
    IF NOT FOUND THEN RETURN '{"error":"reservation_not_found"}'; END IF;
    RETURN jsonb_build_object('released',target);
  ELSIF action='recommend' THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('reservation_id',id,'snapshot_id',snapshot_id,
      'expires_at',expires_at) ORDER BY expires_at,id),'[]') INTO held FROM reservations WHERE node_id=who;
    SELECT coalesce(jsonb_agg(jsonb_build_object('snapshot_id',snapshot_id,'hf_repo_id',hf_repo_id,
      'total_bytes',total_bytes::text,'additional_bytes',additional_bytes::text,
      'verified_copies',verified_copies,'pending',pending)
      ORDER BY verified_copies+pressure,verified_copies,additional_bytes,snapshot_id),'[]') INTO choices
      FROM (SELECT * FROM fitting_snapshots(who,budget,moment)
        WHERE jsonb_array_length(held)<10
        ORDER BY verified_copies+pressure,verified_copies,additional_bytes,snapshot_id LIMIT 10) ranked;
    RETURN jsonb_build_object('recommendations',choices,'reservations',held);
  ELSIF action='reserve' THEN
    IF EXISTS (SELECT FROM reservations WHERE node_id=who AND snapshot_id=target)
      THEN RETURN '{"error":"already_reserved"}'; END IF;
    IF (SELECT count(*) FROM reservations WHERE node_id=who)>=10 OR NOT EXISTS
      (SELECT FROM fitting_snapshots(who,budget,moment) WHERE snapshot_id=target)
      THEN RETURN '{"error":"unavailable"}'; END IF;
    INSERT INTO reservations(node_id,snapshot_id,reserved_at,expires_at)
      VALUES (who,target,moment,moment+interval '48 hours') RETURNING * INTO item;
    RETURN jsonb_build_object('reservation_id',item.id,'snapshot_id',target,'expires_at',item.expires_at);
  END IF;
  RAISE EXCEPTION 'invalid assignment action';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.assignment(text,text,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.assignment(text,text,uuid) TO weight_index_app;
