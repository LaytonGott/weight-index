import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import paged from "../../../fixtures/manifest-page.json";
import fixture from "../../../fixtures/manifest.json";
import { catalogRead, exportCatalog } from "../catalog";
import { parseRevision, saveRevision } from "./huggingface";
import { testPostgres } from "./test-postgres";

function reader(db: NodePgDatabase) {
  return async (endpoint: "models"|"manifest"|"stats", query = "", status = 200) => {
    const response = await catalogRead(db,new Request("https://registry.example/api/"+endpoint+query),endpoint);
    assert.equal(response.status,status);
    assert.match(response.headers.get("cache-control") ?? "",/no-store/);
    const text = await response.text();
    assert.doesNotMatch(text,/expected_digest|nonce|challenge_id|ed25519|node_id|response_digest|https?:|bank_remaining/);
    return JSON.parse(text);
  };
}

test("only current complete recent proof sets count, independent of claim labels", async t => {
  const keys = Array.from({length:6}, () => generateKeyPairSync("ed25519").publicKey
    .export({type:"spki",format:"der"}).subarray(-32).toString("hex"));
  const {app,pool} = await testPostgres(t,async old => {
    await old.query("INSERT INTO models(hf_repo_id,publisher,display_name) VALUES ($1,'fixture','small')",[fixture.hf_repo_id]);
    await old.query("INSERT INTO model_snapshots(id,model_id,hf_commit_sha) SELECT $1,id,$2 FROM models",
      [fixture.snapshot_id,fixture.hf_commit_sha]);
    for (const file of fixture.files) {
      await old.query(`INSERT INTO model_files(id,snapshot_id,path,size_bytes,is_lfs,sha256,sha256_source)
        VALUES ($1,$2,$3,$4,true,$5,'hf_lfs')`,[file.file_id,fixture.snapshot_id,file.path,file.size_bytes,file.sha256]);
    }
    await old.query("UPDATE model_snapshots SET license_name='mit',license_type='mit',sealed_at=now()");
    // Three complete, one stale, one partial and one suspended. Historical
    // timestamps are inserted before the migration that introduced DB stamping.
    for (const [i,key] of keys.entries()) {
      const id = randomUUID();
      await old.query("INSERT INTO nodes(id,auth_method,ed25519_public_key,status) VALUES ($1,'ed25519',$2,$3)",
        [id,key,i===5 ? "suspended" : "active"]);
      for (const file of fixture.files.slice(0,i===4 ? 1 : 2)) {
        const nonce = randomBytes(32);
        const digest = createHash("sha256").update(nonce).update(file.path).digest("hex");
        await old.query("INSERT INTO node_backups(node_id,file_id) VALUES ($1,$2)",[id,file.file_id]);
        const challenge = randomUUID();
        await old.query(`INSERT INTO verification_challenges
          (id,node_id,file_id,"offset",length,nonce,expected_digest,reference_source,status,issued_at,expires_at)
          SELECT $1,$2,$3,0,$4,$5,$6,'precomputed','issued',stamp,stamp+interval '10 minutes'
          FROM (SELECT now()-$7::interval AS stamp) a`,
          [challenge,id,file.file_id,file.size_bytes,nonce.toString("hex"),digest,i===3 ? "31 days":"1 day"]);
        await old.query(`UPDATE verification_challenges SET status='passed',response_digest=$2,
          responded_at=issued_at+interval '1 minute' WHERE id=$1`,[challenge,digest]);
      }
    }
  });
  const get = reader(app);
  assert.equal((await get("stats")).models,0);
  await pool.query("UPDATE models SET current_hf_commit_sha=$1",[fixture.hf_commit_sha]);
  const query = "?snapshot_id="+fixture.snapshot_id;
  assert.deepEqual(await get("manifest",query),fixture);
  const first = await get("manifest",query+"&limit=2");
  assert.deepEqual(first.files,fixture.files.slice(0,2));
  assert.equal(first.next_cursor,fixture.files[1]!.file_id);
  const next = await get("manifest",query+"&cursor="+first.next_cursor);
  assert.deepEqual(next.files,fixture.files.slice(2));
  assert.equal(next.next_cursor,null);
  const stats = await get("stats");
  assert.ok(Number.isFinite(Date.parse(stats.generated_at)));
  assert.equal(stats.generated_at,new Date(stats.generated_at).toISOString());
  assert.deepEqual({...stats,generated_at:null},{
    models:1,snapshots:1,files:3,tracked_bytes:"3",verified_bytes:"9",models_preserved:1,
    models_at_risk:0,snapshots_with_zero_verified_backups:0,verified_backups:3,active_seeders:0,nodes:5,generated_at:null,
  });
  const page = await get("models","?risk=healthy");
  assert.equal(page.models[0].snapshots[0].verified_backup_count,3);
  for (const key of keys) assert.ok(!JSON.stringify(page).includes(key));
  await pool.query("UPDATE nodes SET status='retired' WHERE ed25519_public_key=$1",[keys[1]]);
  assert.equal((await get("models","?risk=at_risk")).models[0].snapshots[0].verified_backup_count,2);
  assert.equal((await get("stats")).models_at_risk,1);
  // Two real complete nodes opt in. No stored counter can create a live report.
  await pool.query("UPDATE models SET license_name='mit',license_type='mit',redistribution_allowed=true");
  await pool.query("UPDATE models SET bt_v2_infohash=repeat('f',64)");
  for (const i of [1,3,4,5]) {
    const result=await pool.query("SELECT seeding_report($1,$2,repeat('f',64)) AS report",[keys[i],fixture.snapshot_id]);
    assert.deepEqual(result.rows[0].report,{error:i===3 || i===4?"verification_required":"unauthenticated"});
  }
  const planning=async()=> (await pool.query(`SELECT id,
    (SELECT sum(size_bytes) FROM committed_files(n.id,now())) AS bytes,
    (SELECT count(*) FROM reservations WHERE node_id=n.id) AS plans,
    (SELECT count(*) FROM fitting_snapshots(n.id,100,now())) AS fits FROM nodes n ORDER BY id`)).rows;
  const before=await planning();
  for (const i of [0,2]) {
    const result=await pool.query("SELECT seeding_report($1,$2,repeat('f',64)) AS report",[keys[i],fixture.snapshot_id]);
    assert.equal(result.rows[0].report.reporting,true);
  }
  const snap=(await get("models")).models[0].snapshots[0];
  assert.equal(snap.active_seeders,2);
  const totals=await get("stats");
  assert.equal(totals.active_seeders,2);
  assert.equal(totals.verified_backups,2);
  assert.deepEqual(await planning(),before);
  await pool.query("UPDATE nodes SET status='suspended' WHERE ed25519_public_key=$1",[keys[0]]);
  assert.equal((await get("stats")).active_seeders,1);
  assert.equal((await pool.query("SELECT FROM seeding_leases l JOIN nodes n ON n.id=l.node_id WHERE n.ed25519_public_key=$1",[keys[0]])).rowCount,0);
  // The old proofs cannot be edited. Pair a live lease with the 31-day-old
  // proof set from the historical schema to check read-time expiry.
  await pool.query(`INSERT INTO seeding_leases SELECT id,$2,repeat('f',64),now(),now()+interval '1 hour'
    FROM nodes WHERE ed25519_public_key=$1`,[keys[3],fixture.snapshot_id]);
  assert.equal((await pool.query("SELECT FROM seeding_leases")).rowCount,2);
  assert.equal((await get("stats")).active_seeders,1);
  await pool.query("UPDATE models SET current_hf_commit_sha=repeat('a',40)");
  await pool.query("INSERT INTO model_snapshots(id,model_id,hf_commit_sha) SELECT $1,id,current_hf_commit_sha FROM models",[paged.snapshot_id]);
  assert.deepEqual((await get("models")).models,[]);
  assert.equal((await get("stats")).verified_bytes,"0");
  await get("manifest",query,404);
  assert.deepEqual((await pool.query("SELECT seeding_report($1,$2,repeat('f',64)) AS report",[keys[2],fixture.snapshot_id])).rows[0].report,{error:"seeding_unavailable"});
  const newQuery = "?snapshot_id="+paged.snapshot_id;
  await get("manifest",newQuery,404);
  const seal = "UPDATE model_snapshots SET sealed_at=now() WHERE id=$1";
  await assert.rejects(pool.query(seal,[paged.snapshot_id]),/empty snapshot/);
  await pool.query(`INSERT INTO model_files(id,snapshot_id,path,size_bytes,is_lfs,git_blob_sha1)
    VALUES ($1,$2,'a',1,false,$3),('00000000-0000-4000-8000-000000000004',$2,'bc',2,false,$4)`,
    [paged.files[0]!.file_id,paged.snapshot_id,createHash("sha1").update("blob 1\0a").digest("hex"),
      createHash("sha1").update("blob 2\0bc").digest("hex")]);
  await pool.query(seal,[paged.snapshot_id]);
  assert.deepEqual(await get("manifest",newQuery+"&limit=1"),paged);
  const fresh = (await get("models")).models[0];
  assert.equal(fresh.risk,"critical");
  assert.equal(fresh.snapshots[0].verified_backup_count,0);
  assert.equal((await get("stats")).verified_bytes,"0");
  assert.equal((await catalogRead(app,new Request("https://registry.example/api/models",{method:"HEAD"}),"models")).status,200);
});

test("bounded catalog pages, exact totals and retrieval revocation", async t => {
  const {app,db,pool} = await testPostgres(t);
  const get = reader(app);
  for (const bad of ["limit=0","limit=101","limit=1e2","limit=3&limit=4","q=%25","q=%00",
    "license_type=MIT","origin_country=USA","cursor=1","offset=1","q="+ "x".repeat(513),"q="+"x".repeat(97),
    "risk=all","__proto__=leak","q=%27%20OR%201%3D1"]) await get("models","?"+bad,400);
  await get("stats","?include=keys",400);
  await get("models","?snapshot_id=bad",400);
  assert.deepEqual((await get("models","?snapshot_id="+fixture.snapshot_id)).models,[]);
  await get("manifest","?snapshot_id=../foo",400);
  await get("manifest","",400);
  for (const extra of ["limit=101","cursor=bad","snapshot_id="+fixture.snapshot_id])
    await get("manifest","?snapshot_id="+fixture.snapshot_id+"&"+extra,400);
  await get("manifest","?snapshot_id="+randomUUID(),404);
  const size = Number.MAX_SAFE_INTEGER;
  const data = Buffer.from("abc");
  const revision = (id:string, license:string, sha="a") => parseRevision({repo:id,originCountry:"US"},{
    id,sha:sha.repeat(40),cardData:{license},siblings:[
      {rfilename:"weights",size,blobId:"d".repeat(40),lfs:{size,sha256:"c".repeat(64)}},
      {rfilename:"config",size:3,blobId:createHash("sha1").update("blob 3\0").update(data).digest("hex")},
    ],
  });
  await saveRevision(db,revision("org/a_b","mit"));
  await saveRevision(db,revision("org/axb","gemma"));
  const hash = "f".repeat(64);
  await pool.query("UPDATE models SET bt_v2_infohash=$1,active_seeders=2 WHERE redistribution_allowed",[hash]);
  // Publishing a new hash invalidates any reports from the previous swarm.
  assert.equal((await get("stats")).active_seeders,0);
  await pool.query("UPDATE models SET active_seeders=2 WHERE bt_v2_infohash=$1",[hash]);
  const exported=await exportCatalog(app);
  assert.match(exported.headers.get("cache-control")??"",/s-maxage/);
  const lines=(await exported.text()).trim().split("\n");
  assert.equal(lines.length,2);
  for(const line of lines){
    assert.doesNotMatch(line,/mirror|magnet|node_id|nonce|infohash|expected_digest/);
    assert.equal(JSON.parse(line).files.length,2);
  }
  const first = await get("models","?limit=1");
  assert.equal(first.models.length,1);
  assert.equal(first.next_cursor,first.models[0].id);
  const second = await get("models","?limit=1&cursor="+first.next_cursor);
  assert.equal(second.models.length,1);
  assert.ok(second.models[0].id>first.next_cursor);
  assert.equal(second.next_cursor,null);
  const restricted = await get("models","?license_type=gemma");
  assert.equal(restricted.models[0].redistribution_allowed,false);
  assert.doesNotMatch(JSON.stringify(restricted),/bt_v2_infohash|magnet|active_seeders/);
  const page = await get("models","?q=A_B&origin_country=US&risk=critical");
  assert.equal(page.models.length,1);
  const snap = page.models[0].snapshots[0];
  assert.equal(snap.sealed_at,new Date(snap.sealed_at).toISOString());
  assert.equal(snap.magnet,"magnet:?xt=urn:btmh:1220"+hash);
  assert.equal(snap.bt_v2_infohash,hash);
  assert.equal(snap.active_seeders,0); // A forged stored count has no authority.
  assert.deepEqual(await get("models","?snapshot_id="+snap.id),page);
  assert.equal(snap.total_bytes,"9007199254740994");
  assert.equal(snap.files_missing_sha256,1);
  const totals = await get("stats");
  assert.equal(totals.tracked_bytes,"18014398509481988");
  assert.equal(totals.active_seeders,0);
  assert.equal(totals.snapshots_with_zero_verified_backups,2);
  assert.equal(totals.models_at_risk,2);
  const query = "?snapshot_id="+snap.id;
  const raw = await get("manifest",query);
  assert.doesNotMatch(JSON.stringify(raw),/magnet|infohash|seeders/);
  const index = raw.files[0].path==="config" ? 0 : 1;
  assert.equal(raw.files[index].sha256,null);
  const digest = createHash("sha256").update(data).digest("hex");
  await pool.query("INSERT INTO file_checksums(file_id,sha256) VALUES ($1,$2)",[raw.files[index].file_id,digest]);
  assert.equal((await get("manifest",query)).files[index].sha256,digest);
  assert.equal((await get("models","?q=a_b")).models[0].snapshots[0].files_missing_sha256,0);
  await saveRevision(db,revision("org/a_b","gemma"));
  assert.doesNotMatch(JSON.stringify(await get("models")),/bt_v2_infohash|magnet|active_seeders|ffffffffffffffff/);
  assert.equal((await get("stats")).active_seeders,0);
  await saveRevision(db,revision("org/a_b","mit","b"));
  await get("manifest",query,404);
  assert.deepEqual((await get("models","?snapshot_id="+snap.id)).models,[]);
  assert.equal((await get("stats")).tracked_bytes,totals.tracked_bytes);
});
