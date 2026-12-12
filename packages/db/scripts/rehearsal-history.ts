import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import type { Pool } from "pg";

// Seed through the real pre-clock schema. The byte in each file is its
// one-character name. 900 keys claim all ten files and 200 claim half.
export async function proofHistory(pool:Pool) {
  const keys=Array.from({length:1100},()=>generateKeyPairSync("ed25519").publicKey
    .export({type:"spki",format:"der"}).subarray(-32).toString("hex"));
  await pool.query(`INSERT INTO nodes(auth_method,ed25519_public_key)
    SELECT 'ed25519',key FROM unnest($1::text[]) AS key`,[keys]);
  await pool.query(`
    INSERT INTO models(hf_repo_id,publisher,display_name) VALUES('fixture/history','fixture','history');
    INSERT INTO model_snapshots(model_id,hf_commit_sha) SELECT id,repeat('a',40) FROM models;
    INSERT INTO model_files(snapshot_id,path,size_bytes,is_lfs,sha256,sha256_source)
      SELECT id,chr(i),1,true,encode(sha256(convert_to(chr(i),'UTF8')),'hex'),'hf_lfs'
      FROM model_snapshots CROSS JOIN generate_series(97,106) i;
    UPDATE model_snapshots SET sealed_at=now();
    INSERT INTO node_backups(node_id,file_id) SELECT n.id,f.id
      FROM (SELECT id,row_number() OVER (ORDER BY id) AS pos FROM nodes) n CROSS JOIN model_files f
      WHERE n.pos<=900 OR f.path IN ('a','b','c','d','e');
  `);
  for(let day=73; day>=1; day-=8) {
    const draws=await pool.query(`WITH sample AS MATERIALIZED (
      SELECT node_id,file_id,uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()) AS nonce,
        now()-interval '1 day'*$1 AS stamp,convert_to(f.path,'UTF8') AS bytes
      FROM node_backups b JOIN model_files f ON f.id=b.file_id
    )
    INSERT INTO verification_challenges(node_id,file_id,"offset",length,nonce,expected_digest,
      reference_source,status,issued_at,expires_at)
    SELECT node_id,file_id,0,1,encode(nonce,'hex'),encode(sha256(nonce||bytes),'hex'),
      'precomputed','issued',stamp,stamp+interval '10 minutes' FROM sample`,[day]);
    assert.equal(draws.rowCount,10000);
    const closed=await pool.query(`WITH outcomes AS (
      SELECT v.id, CASE WHEN f.path='a' AND n.pos<=50 THEN 'failed'
        WHEN f.path='b' AND n.pos BETWEEN 51 AND 100 THEN 'expired' ELSE 'passed' END AS outcome,
        convert_to(f.path,'UTF8') AS bytes
      FROM verification_challenges v JOIN model_files f ON f.id=v.file_id
      JOIN (SELECT id,row_number() OVER (ORDER BY id) AS pos FROM nodes) n ON n.id=v.node_id
      WHERE v.status='issued'
    )
    UPDATE verification_challenges v SET status=o.outcome::challenge_status,
      response_digest=CASE WHEN o.outcome<>'expired' THEN encode(sha256(decode(nonce,'hex')||
        CASE WHEN o.outcome='failed' THEN 'x'::bytea ELSE o.bytes END),'hex') END,
      responded_at=CASE WHEN o.outcome<>'expired' THEN issued_at+interval '1 minute' END
    FROM outcomes o WHERE o.id=v.id`);
    assert.equal(closed.rowCount,10000);
  }
}

export async function measurePlans(pool:Pool) {
  const {rows:[counts]}=await pool.query(`SELECT
    count(*) FILTER(WHERE status='passed')::int AS passed,
    count(*) FILTER(WHERE status='failed' AND response_digest<>expected_digest)::int AS failed,
    count(*) FILTER(WHERE status='expired')::int AS expired,
    count(*) FILTER(WHERE status='banked')::int AS banked,
    count(*) FILTER(WHERE issued_at>now()-interval '30 days')::int AS recent
    FROM verification_challenges`);
  assert.deepEqual(counts,{passed:99000,failed:500,expired:500,banked:15,recent:40000});
  await pool.query("ANALYZE");
  const plans=[];
  const client=await pool.connect();
  try {
    // Direct plan inspection needs reads that are deliberately unavailable
    // to the web role. Reproduce the assignment definer's table ownership
    // for row security in a transaction, then roll back the role and grants.
    await client.query(`BEGIN;
      CREATE ROLE rehearsal_owner NOLOGIN NOSUPERUSER;
      ALTER TABLE verification_challenges OWNER TO rehearsal_owner;
      GRANT SELECT ON complete_nodes,nodes,node_backups,models,model_snapshots,model_files,
        verification_challenges,file_checksums,reservations TO rehearsal_owner;
      GRANT EXECUTE ON FUNCTION committed_files(uuid,timestamptz),
        fitting_snapshots(uuid,bigint,timestamptz) TO rehearsal_owner;
      SET LOCAL ROLE rehearsal_owner`);
    const {rows:[holder]}=await client.query(`SELECT node_id,capacity_bytes FROM complete_nodes c
      JOIN nodes n ON n.id=c.node_id WHERE capacity_bytes=50000000 LIMIT 1`);
    assert.ok(holder);
    assert.equal((await client.query("SELECT * FROM committed_files($1,now())",[holder.node_id])).rowCount,10);
    for (const [name,statement,params,expected] of [
      ["complete_nodes","SELECT * FROM complete_nodes",[],800],
      ["fitting_snapshots","SELECT * FROM fitting_snapshots($1,$2,now())",[holder.node_id,holder.capacity_bytes],1],
      ["recent_activity","SELECT * FROM recent_activity(NULL)",[],20],
    ] as const) {
      if(name==="recent_activity") await client.query("SET LOCAL ROLE weight_index_app");
      assert.equal((await client.query("SELECT rolsuper FROM pg_roles WHERE rolname=current_user")).rows[0].rolsuper,false);
      const {rows}=await client.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+statement,[...params]);
      const result=rows[0]["QUERY PLAN"][0];
      const plan=result.Plan;
      assert.equal(plan["Actual Rows"],expected);
      const ms=Number(result["Execution Time"]);
      assert.ok(ms>0 && ms<5000, name+" exceeded the runtime statement budget");
      plans.push({name,ms,rows:plan["Actual Rows"],hits:plan["Shared Hit Blocks"],
        reads:plan["Shared Read Blocks"],tempWrites:plan["Temp Written Blocks"]});
    }
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  return plans;
}
