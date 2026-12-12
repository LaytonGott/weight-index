CREATE INDEX "verification_challenges_recent_idx" ON "verification_challenges" USING btree ("issued_at" DESC NULLS LAST) WHERE "verification_challenges"."issued_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "verification_challenges_latest_idx" ON "verification_challenges" USING btree ("node_id","file_id","issued_at" DESC NULLS LAST) WHERE "verification_challenges"."issued_at" IS NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE VIEW verified_backup_counts AS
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
SELECT s.id AS snapshot_id, count(c.node_id) AS verified_backup_count
FROM model_snapshots s LEFT JOIN complete c ON c.snapshot_id = s.id
WHERE s.sealed_at IS NOT NULL GROUP BY s.id;
