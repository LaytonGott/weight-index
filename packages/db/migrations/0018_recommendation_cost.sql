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
      ) > CASE WHEN EXISTS (SELECT FROM verification_challenges c WHERE c.file_id=f.id
        AND c.status='passed' AND c.responded_at>moment-interval '30 days') THEN 1 ELSE 0 END)
  ) files ON files.total>0
  WHERE s.sealed_at IS NOT NULL AND coalesce(v.copies,0)+coalesce(p.pending,0)<3
    AND files.needed+coalesce((SELECT sum(size_bytes) FROM used),0)<=budget
    AND NOT coalesce(v.held,false)
    AND NOT EXISTS (SELECT FROM reservations r WHERE r.snapshot_id=s.id AND r.node_id=who AND r.expires_at>moment)
$$;
