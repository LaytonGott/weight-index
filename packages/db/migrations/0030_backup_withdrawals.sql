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

  -- A withdrawal lets the key prove a new copy, but it must not reset the
  -- renewal cooldown. Otherwise one key could withdraw and prove again every
  -- few minutes and use up the file's finite draws. After any withdrawal, a
  -- key gets at most three draws per file per week. A still-valid pass is
  -- reported above first, because reusing it spends no draw.
  IF since > '-infinity' AND (SELECT count(*) FROM verification_challenges
      WHERE node_id = owner_id AND file_id = target AND issued_at > moment - interval '168 hours') >= 3
  THEN RETURN '{"error":"rate_limited"}'; END IF;

  IF capacity IS NULL OR bytes_needed + (
    SELECT coalesce(sum(size_bytes),0) FROM committed_files(owner_id,moment) WHERE file_id <> target
  ) > capacity THEN RETURN '{"error":"insufficient_capacity"}'; END IF;

  IF NOT EXISTS (SELECT FROM verification_challenges WHERE file_id = target AND node_id = owner_id
      AND status = 'passed' AND responded_at > moment - interval '30 days' AND issued_at > since) THEN
    IF (SELECT count(*) FROM verification_challenges WHERE file_id = target
      AND issued_at > moment - interval '10 minutes') >= 8
    THEN RETURN '{"error":"rate_limited"}'; END IF;

    -- Once there is a recent holder, preserve one draw for renewal.
    -- A pass from a copy that was later withdrawn does not make a holder.
    IF NOT EXISTS (SELECT FROM verification_challenges WHERE file_id = target AND status = 'banked' OFFSET 1)
      AND EXISTS (SELECT FROM verification_challenges c LEFT JOIN node_backups b
          ON b.node_id = c.node_id AND b.file_id = c.file_id
        WHERE c.file_id = target AND c.status = 'passed' AND c.responded_at > moment - interval '30 days'
          AND (b.withdrawn_at IS NULL OR c.issued_at > b.withdrawn_at))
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
-- list: the key's own committed snapshots, most widely held first. A target
-- snapshot is always included when the key holds or plans it.
-- withdraw: the key deleted its copy. Counts, plans and seeding reports end now.
-- With min_others set, the withdrawal happens only while at least that many
-- other keys still hold a counted copy. Withdrawals of one snapshot run one at
-- a time, so racing keys cannot all drop below it.
CREATE FUNCTION public.backup_action(actor text, action text, target uuid, min_others int) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who uuid;
  budget bigint;
  moment timestamptz;
  plans_ended int;
  files_ended int;
  listing jsonb;
BEGIN
  -- Listing only reads, so it does not hold the node lock that challenges need.
  IF action='list' THEN
    SELECT id,capacity_bytes INTO who,budget FROM nodes
      WHERE ed25519_public_key=actor AND status='active';
  ELSE
    SELECT id,capacity_bytes INTO who,budget FROM nodes
      WHERE ed25519_public_key=actor AND status='active' FOR UPDATE;
  END IF;
  IF NOT FOUND THEN RETURN '{"error":"unauthenticated"}'; END IF;
  moment:=clock_timestamp();
  IF action='list' THEN
    WITH used AS MATERIALIZED (SELECT * FROM committed_files(who,moment)),
    mine AS MATERIALIZED (
      SELECT f.snapshot_id,sum(u.size_bytes) AS bytes FROM used u
      JOIN model_files f ON f.id=u.file_id GROUP BY f.snapshot_id
    ),
    -- Count copies only for this key's own snapshots, not the whole registry.
    evidence AS MATERIALIZED (SELECT c.snapshot_id,c.node_id FROM complete_nodes c
      WHERE c.snapshot_id IN (SELECT snapshot_id FROM mine)),
    coverage AS (
      SELECT snapshot_id,count(*)::int AS copies,bool_or(node_id=who) AS complete
      FROM evidence GROUP BY snapshot_id
    ),
    held AS (
      SELECT mine.snapshot_id,m.hf_repo_id,mine.bytes,total.bytes AS total,
        coalesce(c.copies,0) AS copies,coalesce(c.complete,false) AS complete,
        coalesce(s.hf_commit_sha=m.current_hf_commit_sha,false) AS current,
        EXISTS (SELECT FROM reservations r WHERE r.node_id=who AND r.snapshot_id=mine.snapshot_id
          AND r.expires_at>moment) AS planned,
        EXISTS (SELECT FROM verification_challenges v JOIN model_files f ON f.id=v.file_id
          WHERE v.node_id=who AND f.snapshot_id=mine.snapshot_id AND v.status='issued'
            AND v.expires_at>moment) AS open_check
      FROM mine JOIN model_snapshots s ON s.id=mine.snapshot_id JOIN models m ON m.id=s.model_id
      JOIN LATERAL (SELECT sum(size_bytes) AS bytes FROM model_files WHERE snapshot_id=s.id) total ON true
      LEFT JOIN coverage c ON c.snapshot_id=mine.snapshot_id
    ),
    -- The 100 most widely held (the copies a client may drop), the 100 least
    -- held (the copies that matter most), and the snapshot the caller asks
    -- about, so a client planning that model always sees its own copy.
    shown AS (
      (SELECT * FROM held ORDER BY copies DESC,bytes DESC,snapshot_id LIMIT 100)
      UNION (SELECT * FROM held ORDER BY copies ASC,bytes DESC,snapshot_id LIMIT 100)
      UNION SELECT * FROM held WHERE snapshot_id=target
    )
    SELECT jsonb_build_object(
      'capacity_bytes',budget::text,
      'committed_bytes',(SELECT coalesce(sum(size_bytes),0) FROM used)::text,
      'total_holdings',(SELECT count(*) FROM held),
      'holdings',coalesce((SELECT jsonb_agg(jsonb_build_object('snapshot_id',snapshot_id,
        'hf_repo_id',hf_repo_id,'committed_bytes',bytes::text,'total_bytes',total::text,
        'verified_copies',copies,'complete',complete,'current',current,'planned',planned,
        'open_check',open_check)
        ORDER BY copies DESC,bytes DESC,snapshot_id) FROM shown),'[]')) INTO listing;
    RETURN listing;
  ELSIF action='withdraw' THEN
    PERFORM FROM model_snapshots WHERE id=target FOR NO KEY UPDATE;
    -- Checks that ran out unanswered belong to the deleted copy. Close them
    -- here, so they do not count as failures against a fresh copy later.
    UPDATE verification_challenges c SET status='expired' FROM model_files f
      WHERE f.id=c.file_id AND f.snapshot_id=target AND c.node_id=who
        AND c.status='issued' AND c.expires_at<=moment;
    -- An open challenge may still be answered from the old copy. Let it settle first.
    IF EXISTS (SELECT FROM verification_challenges c JOIN model_files f ON f.id=c.file_id
      WHERE c.node_id=who AND f.snapshot_id=target AND c.status='issued' AND c.expires_at>moment)
      THEN RETURN '{"error":"challenge_open"}'; END IF;
    IF min_others IS NOT NULL AND (SELECT count(*) FROM complete_nodes c
        WHERE c.snapshot_id=target AND c.node_id<>who) < min_others
      THEN RETURN '{"error":"too_few_copies"}'; END IF;
    DELETE FROM reservations WHERE node_id=who AND snapshot_id=target;
    GET DIAGNOSTICS plans_ended = ROW_COUNT;
    -- A fresh copy starts without the old one's failure backoff. The weekly
    -- draw cap in issue_challenge still applies after any withdrawal.
    UPDATE node_backups b SET withdrawn_at=moment,is_seeding=false,consecutive_failures=0
      FROM model_files f
      WHERE b.file_id=f.id AND f.snapshot_id=target AND b.node_id=who;
    GET DIAGNOSTICS files_ended = ROW_COUNT;
    DELETE FROM seeding_leases WHERE node_id=who AND snapshot_id=target;
    IF plans_ended+files_ended=0 THEN RETURN '{"error":"backup_not_found"}'; END IF;
    RETURN jsonb_build_object('withdrawn',target);
  END IF;
  RAISE EXCEPTION 'invalid backup action';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.backup_action(text,text,uuid,int) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.backup_action(text,text,uuid,int) TO weight_index_app;
--> statement-breakpoint
-- Same view as 0024, but a withdrawn copy no longer holds back a renewal draw.
CREATE OR REPLACE VIEW public.verified_backup_counts AS
SELECT s.id AS snapshot_id,count(n.node_id) AS verified_backup_count, (
  SELECT coalesce(bool_and(
    coalesce(f.sha256,h.sha256) IS NOT NULL AND (f.size_bytes=0 OR
      (SELECT count(*) FROM (SELECT FROM public.verification_challenges c
        WHERE c.file_id=f.id AND c.status='banked' AND c.reference_source='precomputed'
          AND c.expected_digest IS NOT NULL LIMIT 2) draws)
      > CASE WHEN EXISTS (SELECT FROM public.verification_challenges c LEFT JOIN public.node_backups b
          ON b.node_id=c.node_id AND b.file_id=c.file_id
        WHERE c.file_id=f.id AND c.status='passed' AND c.responded_at>now()-interval '30 days'
          AND (b.withdrawn_at IS NULL OR c.issued_at>b.withdrawn_at)) THEN 1 ELSE 0 END)
    ) AND bool_or(f.size_bytes>0),false)
  FROM public.model_files f LEFT JOIN public.file_checksums h ON h.file_id=f.id
  WHERE f.snapshot_id=s.id
) AS bank_ready
FROM public.model_snapshots s LEFT JOIN public.complete_nodes n ON n.snapshot_id=s.id
WHERE s.sealed_at IS NOT NULL GROUP BY s.id;
--> statement-breakpoint
-- Same as 0018, but a withdrawn copy no longer holds back a renewal draw.
CREATE OR REPLACE FUNCTION public.fitting_snapshots(who uuid, budget bigint, moment timestamptz)
RETURNS TABLE(snapshot_id uuid,hf_repo_id text,total_bytes numeric,additional_bytes numeric,
  verified_copies int,pending int,pressure numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  WITH used AS MATERIALIZED (SELECT * FROM committed_files(who,moment)),
  evidence AS MATERIALIZED (SELECT snapshot_id,node_id FROM complete_nodes),
  coverage AS (
    SELECT snapshot_id,count(*) AS copies,bool_or(node_id=who) AS held
    FROM evidence GROUP BY snapshot_id
  ),
  plans AS (
    SELECT r.snapshot_id,count(*)::int AS pending,
      sum(least(1,extract(epoch FROM r.expires_at-moment)/21600)) AS pressure
    FROM reservations r WHERE r.expires_at>moment AND NOT EXISTS
      (SELECT FROM evidence v WHERE v.node_id=r.node_id AND v.snapshot_id=r.snapshot_id)
    GROUP BY r.snapshot_id
  )
  SELECT s.id,m.hf_repo_id,files.total,files.needed,coalesce(v.copies,0)::int,
    coalesce(p.pending,0),coalesce(p.pressure,0)
  FROM models m JOIN model_snapshots s ON s.model_id=m.id AND s.hf_commit_sha=m.current_hf_commit_sha
  LEFT JOIN coverage v ON v.snapshot_id=s.id
  LEFT JOIN plans p ON p.snapshot_id=s.id
  JOIN LATERAL (
    SELECT sum(f.size_bytes) AS total,coalesce(sum(f.size_bytes) FILTER (WHERE u.file_id IS NULL),0) AS needed
    FROM model_files f LEFT JOIN used u ON u.file_id=f.id LEFT JOIN file_checksums h ON h.file_id=f.id
    WHERE f.snapshot_id=s.id
    HAVING count(*) BETWEEN 1 AND 10000 AND bool_and(coalesce(f.sha256,h.sha256) IS NOT NULL)
      AND bool_and(f.size_bytes=0 OR u.file_id IS NOT NULL OR (
        SELECT count(*) FROM (SELECT FROM verification_challenges c WHERE c.file_id=f.id
          AND c.status='banked' LIMIT 2) available
      ) > CASE WHEN EXISTS (SELECT FROM verification_challenges c LEFT JOIN node_backups b
          ON b.node_id=c.node_id AND b.file_id=c.file_id
        WHERE c.file_id=f.id AND c.status='passed' AND c.responded_at>moment-interval '30 days'
          AND (b.withdrawn_at IS NULL OR c.issued_at>b.withdrawn_at)) THEN 1 ELSE 0 END)
  ) files ON files.total>0
  WHERE s.sealed_at IS NOT NULL AND coalesce(v.copies,0)+coalesce(p.pending,0)<3
    AND files.needed+coalesce((SELECT sum(size_bytes) FROM used),0)<=budget
    AND NOT coalesce(v.held,false)
    AND NOT EXISTS (SELECT FROM reservations r WHERE r.snapshot_id=s.id AND r.node_id=who AND r.expires_at>moment)
$$;
