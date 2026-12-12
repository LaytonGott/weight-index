-- All functions run with an explicit trusted search path, including triggers
-- that resolve table names at execution time. Never grant app table access.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.issue_challenge(actor text, target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  owner_id uuid;
  pending verification_challenges%ROWTYPE;
  chosen verification_challenges%ROWTYPE;
BEGIN
  -- One lock order for both endpoints: active identity, then challenge.
  SELECT id INTO owner_id FROM nodes
    WHERE ed25519_public_key = actor AND status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"error":"unauthenticated"}'; END IF;
  IF NOT EXISTS (
    SELECT FROM model_files f JOIN model_snapshots s ON s.id = f.snapshot_id
    WHERE f.id = target AND s.sealed_at IS NOT NULL AND f.size_bytes BETWEEN 1 AND 9007199254740991
  ) THEN RETURN '{"error":"file_not_found"}'; END IF;

  SELECT * INTO pending FROM verification_challenges
    WHERE node_id = owner_id AND file_id = target AND status = 'issued' FOR UPDATE;
  IF FOUND THEN
    IF pending.expires_at > clock_timestamp() THEN RETURN '{"error":"challenge_open"}'; END IF;
    UPDATE verification_challenges SET status = 'expired' WHERE id = pending.id;
    UPDATE node_backups SET status = 'failed', last_failed_at = pending.expires_at,
      consecutive_failures = consecutive_failures + 1 WHERE node_id = owner_id AND file_id = target;
  END IF;

  -- Protect the finite bank from repeated requests for the same file.
  IF EXISTS (SELECT FROM verification_challenges WHERE node_id = owner_id
    AND file_id = target AND issued_at > clock_timestamp() - interval '10 minutes')
  THEN RETURN '{"error":"rate_limited"}'; END IF;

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
REVOKE ALL ON FUNCTION public.issue_challenge(text, uuid) FROM PUBLIC;
--> statement-breakpoint
-- Lock through the comparison in the caller's transaction. Never return a raw
-- answer. The comparison token is SHA-256 of the 32 decoded digest bytes.
CREATE FUNCTION public.lock_challenge(actor text, target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  owner_id uuid;
  proof verification_challenges%ROWTYPE;
BEGIN
  SELECT id INTO owner_id FROM nodes
    WHERE ed25519_public_key = actor AND status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"error":"unauthenticated"}'; END IF;
  SELECT * INTO proof FROM verification_challenges
    WHERE id = target AND node_id IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"error":"challenge_not_found"}'; END IF;
  IF proof.node_id <> owner_id THEN RETURN '{"error":"wrong_node"}'; END IF;
  IF proof.status <> 'issued' THEN RETURN '{"error":"already_answered"}'; END IF;
  IF proof.expected_digest IS NULL OR proof.reference_source IS NULL
    THEN RETURN '{"error":"no_trusted_reference"}'; END IF;
  RETURN jsonb_build_object('commitment', encode(sha256(decode(proof.expected_digest, 'hex')), 'hex'));
END $fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.lock_challenge(text, uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.finish_challenge(actor text, target uuid, answer text, matched boolean) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  owner_id uuid;
  proof verification_challenges%ROWTYPE;
  expected bytea;
  supplied bytea;
  difference integer := 0;
BEGIN
  IF answer IS NULL OR answer !~ '^[0-9a-f]{64}$' OR matched IS NULL
    THEN RAISE EXCEPTION 'invalid response'; END IF;
  SELECT id INTO owner_id FROM nodes
    WHERE ed25519_public_key = actor AND status = 'active' FOR UPDATE;
  SELECT * INTO STRICT proof FROM verification_challenges
    WHERE id = target AND node_id = owner_id AND status = 'issued' FOR UPDATE;
  -- A direct caller cannot use a forged match flag to provoke a constraint
  -- error containing the private row. Compare every byte without early exit.
  expected := decode(proof.expected_digest, 'hex');
  supplied := decode(answer, 'hex');
  FOR i IN 0..31 LOOP
    difference := difference | (get_byte(expected, i) # get_byte(supplied, i));
  END LOOP;
  matched := matched AND difference = 0;
  BEGIN
    IF clock_timestamp() < proof.expires_at THEN
      UPDATE verification_challenges SET response_digest = answer,
        status = CASE WHEN matched THEN 'passed'::challenge_status ELSE 'failed'::challenge_status END
        WHERE id = target RETURNING * INTO proof;
    END IF;
  EXCEPTION WHEN raise_exception THEN
    -- The clock can reach the deadline between the check and stamp_challenge.
    IF SQLERRM <> 'challenge expired' THEN RAISE; END IF;
  END;
  IF proof.status = 'issued' THEN
    UPDATE verification_challenges SET status = 'expired' WHERE id = target RETURNING * INTO proof;
  END IF;
  IF proof.status = 'passed' THEN
    UPDATE node_backups SET status = 'verified', last_passed_at = proof.responded_at,
      consecutive_failures = 0 WHERE node_id = owner_id AND file_id = proof.file_id;
  ELSE
    UPDATE node_backups SET status = 'failed', last_failed_at = coalesce(proof.responded_at, proof.expires_at),
      consecutive_failures = consecutive_failures + 1 WHERE node_id = owner_id AND file_id = proof.file_id;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing backup claim'; END IF;
  RETURN proof.status::text;
END $fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.finish_challenge(text, uuid, text, boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.issue_challenge(text, uuid),
  public.lock_challenge(text, uuid), public.finish_challenge(text, uuid, text, boolean) TO weight_index_app;
