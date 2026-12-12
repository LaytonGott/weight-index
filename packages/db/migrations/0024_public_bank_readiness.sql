-- Reveal one boolean per sealed snapshot, never ranges, digests or inventory.
CREATE OR REPLACE VIEW public.verified_backup_counts AS
SELECT s.id AS snapshot_id,count(n.node_id) AS verified_backup_count, (
  SELECT coalesce(bool_and(
    coalesce(f.sha256,h.sha256) IS NOT NULL AND (f.size_bytes=0 OR
      (SELECT count(*) FROM (SELECT FROM public.verification_challenges c
        WHERE c.file_id=f.id AND c.status='banked' AND c.reference_source='precomputed'
          AND c.expected_digest IS NOT NULL LIMIT 2) draws)
      > CASE WHEN EXISTS (SELECT FROM public.verification_challenges c WHERE c.file_id=f.id
        AND c.status='passed' AND c.responded_at>now()-interval '30 days') THEN 1 ELSE 0 END)
    ) AND bool_or(f.size_bytes>0),false)
  FROM public.model_files f LEFT JOIN public.file_checksums h ON h.file_id=f.id
  WHERE f.snapshot_id=s.id
) AS bank_ready
FROM public.model_snapshots s LEFT JOIN public.complete_nodes n ON n.snapshot_id=s.id
WHERE s.sealed_at IS NOT NULL GROUP BY s.id;
