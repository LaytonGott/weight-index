-- No direct grants on the queue or registry. Each short lease can publish one
-- new metadata-only snapshot. This path never enables distribution or proof.
CREATE FUNCTION public.submit_repository(repo_id text, lease uuid, payload jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  fingerprint text := encode(sha256(convert_to(lower(repo_id),'UTF8')),'hex');
  ident uuid;
  pin uuid;
  job uuid;
  m jsonb := payload->'model';
  files jsonb := payload->'files';
BEGIN
  IF repo_id IS NULL OR length(repo_id)>96 OR repo_id !~ '^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$' THEN RETURN 'invalid'; END IF;
  PERFORM pg_advisory_xact_lock(9201, 7);
  IF EXISTS(SELECT FROM models WHERE lower(hf_repo_id)=lower(repo_id)) THEN RETURN 'existing'; END IF;
  IF lease IS NULL THEN
    IF (SELECT count(*) FROM submissions WHERE requested_at>now()-interval '1 hour')>=60 THEN RETURN 'limited'; END IF;
    INSERT INTO submissions(repo) VALUES(fingerprint)
      ON CONFLICT(repo) DO UPDATE SET state='pending',requested_at=now(),token=gen_random_uuid()
      WHERE submissions.state<>'indexed' AND submissions.requested_at<now()-interval '10 minutes'
      RETURNING token INTO job;
    RETURN coalesce(job::text,'pending');
  END IF;
  IF NOT EXISTS(SELECT FROM submissions WHERE repo=fingerprint AND token=lease AND state='pending'
    AND requested_at>now()-interval '10 minutes') THEN RETURN 'invalid'; END IF;
  IF payload IS NULL THEN
    UPDATE submissions SET state='failed' WHERE token=lease;
    RETURN 'failed';
  END IF;
  IF (m->>'hfRepoId') IS DISTINCT FROM repo_id OR jsonb_typeof(files) IS DISTINCT FROM 'array'
    OR jsonb_array_length(files) NOT BETWEEN 1 AND 500 OR NOT EXISTS(
      SELECT FROM jsonb_array_elements(files) f WHERE f->>'path' ~* '[.](gguf|safetensors)$'
        AND (f->>'isLfs')::boolean AND (f->>'sizeBytes')::bigint>0)
    THEN RETURN 'invalid'; END IF;
  INSERT INTO models(hf_repo_id,display_name,publisher,license_name,license_type,current_hf_commit_sha,format,variant_type,vram_gb_estimate)
    VALUES(repo_id,split_part(repo_id,'/',2),split_part(repo_id,'/',1),m->>'licenseName',(m->>'licenseType')::license_type,
      payload->>'commit',m->>'format',m->>'variantType',(m->>'vramGbEstimate')::int) RETURNING id INTO ident;
  INSERT INTO model_snapshots(model_id,hf_commit_sha,license_type,license_name)
    VALUES(ident,payload->>'commit',(m->>'licenseType')::license_type,m->>'licenseName') RETURNING id INTO pin;
  INSERT INTO model_files(snapshot_id,path,size_bytes,is_lfs,sha256,sha256_source,git_blob_sha1)
    SELECT pin,f->>'path',(f->>'sizeBytes')::bigint,(f->>'isLfs')::boolean,
      CASE WHEN (f->>'isLfs')::boolean THEN f->>'sha256' END,
      CASE WHEN (f->>'isLfs')::boolean THEN 'hf_lfs'::sha256_source END,f->>'gitBlobSha1'
      FROM jsonb_array_elements(files) f;
  UPDATE model_snapshots SET sealed_at=clock_timestamp() WHERE id=pin;
  UPDATE submissions SET state='indexed' WHERE token=lease;
  RETURN 'indexed';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.submit_repository(text,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.submit_repository(text,uuid,jsonb) TO weight_index_app;
