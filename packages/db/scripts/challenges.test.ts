import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { nodeWrite } from "../api";
import { challengeWrite } from "../challenges";
import { modelFiles, modelSnapshots } from "../schema";
import { buildBank } from "./bank";
import { parseRevision, saveRevision } from "./huggingface";
import { testPostgres } from "./test-postgres";

const origin = "https://registry.example";
const ask = "/api/challenges/request";
const verify = "/api/challenges/verify";
const register = "/api/nodes/register";
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function contributor() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  function request(path: string, input: object | string) {
    const body = typeof input === "string" ? input : JSON.stringify(input);
    const nonce = randomBytes(32).toString("hex");
    const ts = Math.floor(Date.now() / 1000);
    const msg = ["weight-index/v2", origin, "POST", path, ts, nonce, hash(Buffer.from(body))].join("\n");
    const sig = sign(null, Buffer.from(msg), privateKey).toString("hex");
    const authorization = `Ed25519 key=${key},ts=${ts},nonce=${nonce},sig=${sig}`;
    return new Request(origin + path, { method: "POST", body, headers: { authorization, "content-type": "application/json" } });
  }
  return { key, request };
}

test("only a timely, owned, single-use answer verifies a backup", { timeout: 90000 }, async t => {
  const { app, pool, db } = await testPostgres(t);
  assert.equal((await app.execute(sql`SELECT current_user`)).rows[0]?.current_user, "weight_index_app");
  assert.equal((await app.execute(sql`SELECT has_table_privilege(current_user, 'verification_challenges','SELECT') AS can_read`)).rows[0]?.can_read, false);
  assert.deepEqual((await app.execute(sql`SELECT session_user AS login,
    has_table_privilege(current_user,'node_backups','SELECT,INSERT,UPDATE,DELETE') AS claims,
    has_column_privilege(current_user,'nodes','status','UPDATE') AS status,
    has_column_privilege(current_user,'nodes','capacity_bytes','UPDATE') AS capacity,
    pg_has_role(session_user, 'postgres', 'MEMBER') AS admin`)).rows,
    [{login:"test_web",claims:false,status:false,capacity:true,admin:false}]);
  await assert.rejects(app.execute(sql`SET ROLE postgres`), /Failed query|permission denied/);
  const original = randomBytes(10000);
  const dir = await mkdtempDisposable(join(tmpdir(), "local-proof-"));
  t.after(() => dir.remove());
  await writeFile(join(dir.path, "sample"), original);
  await saveRevision(db, parseRevision({ repo: "org/base", originCountry: "US" }, {
    id: "org/base", sha: "a".repeat(40), siblings: [{
      rfilename: "sample", size: original.length, blobId: "b".repeat(40),
      lfs: { size: original.length, sha256: hash(original) },
    }],
  }));
  const [file] = await db.select().from(modelFiles);
  const [snapshot] = await db.select().from(modelSnapshots);
  assert.ok(file && snapshot);
  const owner = contributor(), other = contributor(), third = contributor();
  for (const node of [owner, other, third]) {
    const response = await nodeWrite(app, origin, node.request(register, { capacity_bytes: 20000 }), register);
    assert.equal(response.status, 201);
  }
  const issue = (node: typeof owner, id = file.id) =>
    challengeWrite(app, origin, node.request(ask, {file_id:id}), ask);
  const answer = (node: typeof owner, id: string, digest: string) =>
    challengeWrite(app, origin, node.request(verify, { challenge_id: id, digest }), verify);
  const count = async () => (await pool.query("SELECT verified_backup_count::int AS n FROM verified_backup_counts")).rows[0].n;
  assert.equal((await issue(owner, randomUUID())).status, 404);
  assert.equal((await (await issue(owner)).json()).error, "no_trusted_reference");
  assert.equal((await pool.query("SELECT * FROM node_backups")).rowCount, 0);
  await buildBank(db, snapshot.id, dir.path, 3);
  for (const raw of [
    `{"file_id":"${file.id}","file_id":"${file.id}"}`,
    `{"\\u0066ile_id":"${file.id}"}`,
  ]) assert.equal((await challengeWrite(app, origin, owner.request(ask, raw), ask)).status, 400);
  const restricted = await pool.connect();
  try {
    const actor = (await restricted.query("SELECT id FROM nodes LIMIT 1")).rows[0].id;
    await restricted.query("SET ROLE weight_index_verifier");
    await assert.rejects(restricted.query(`INSERT INTO verification_challenges
      (node_id,file_id,"offset",length,nonce,expected_digest,reference_source,status)
      VALUES ($1,$2,0,4096,repeat('a',64),repeat('b',64),'precomputed','issued')`,[actor,file.id]), {code:"42501"});
  } finally { restricted.release(true); }
  const invalid = owner.request(ask, { file_id: file.id });
  invalid.headers.set("authorization", other.request(ask, { file_id: randomUUID() }).headers.get("authorization")!);
  assert.equal((await challengeWrite(app, origin, invalid, ask)).status, 401);
  assert.equal((await challengeWrite(app, origin, owner.request(ask, {file_id:file.id, offset:1}), ask)).status, 400);
  const race = await Promise.all([issue(owner),issue(owner)]);
  assert.deepEqual(race.map(r=>r.status).sort(), [200,409]);
  assert.equal((await race.find(r=>r.status===409)!.json()).error, "challenge_open");
  const success = race.find(r=>r.status===200)!;
  assert.equal(success.headers.get("cache-control"), "private, no-store");
  const proof = await success.json();
  assert.deepEqual(Object.keys(proof).sort(), ["challenge_id","expires_at","file_id","length","nonce","offset"]);
  assert.equal(proof.file_id, file.id);
  assert.equal(proof.length, 4096);
  assert.ok(Date.parse(proof.expires_at) > Date.now());
  assert.match(proof.nonce, /^[0-9a-f]{64}$/);
  const digest = hash(Buffer.concat([Buffer.from(proof.nonce,"hex"), original.subarray(proof.offset,proof.offset+proof.length)]));
  assert.equal((await answer(owner,randomUUID(),digest)).status,404);
  assert.equal((await answer(other,proof.challenge_id,digest)).status,403);
  assert.equal((await answer(owner,proof.challenge_id,"bad")).status,400);
  assert.equal(await count(), 0);
  await pool.query("UPDATE nodes SET status='suspended' WHERE ed25519_public_key=$1",[owner.key]);
  assert.equal((await issue(owner)).status,401);
  assert.equal((await answer(owner,proof.challenge_id,digest)).status,401);
  assert.equal((await pool.query("SELECT status FROM verification_challenges WHERE id=$1",[proof.challenge_id])).rows[0].status,"issued");
  await pool.query("UPDATE nodes SET status='active' WHERE ed25519_public_key=$1",[owner.key]);
  const attempts = await Promise.all([answer(owner,proof.challenge_id,digest),answer(owner,proof.challenge_id,digest)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  assert.deepEqual(await attempts.find(r=>r.status===200)!.json(),
    {challenge_id:proof.challenge_id,result:"passed",backup_verified:true});
  assert.equal((await attempts.find(r=>r.status===409)!.json()).error,"already_answered");
  assert.equal(await count(), 1);
  assert.equal((await issue(owner)).status, 429);

  // Two other nodes contend for the single remaining non-reserved reference.
  const competitors = [other, third];
  const last = await Promise.all(competitors.map(node => issue(node)));
  assert.deepEqual(last.map(r=>r.status).sort(), [200,409]);
  assert.equal((await last.find(r=>r.status===409)!.json()).error,"no_trusted_reference");
  assert.equal((await pool.query("SELECT id FROM verification_challenges WHERE status='banked'")).rowCount,1);
  const node = competitors[last.findIndex(r=>r.status===200)]!;
  const second = await last.find(r=>r.status===200)!.json();
  assert.notEqual(second.nonce, proof.nonce);
  const slice = Buffer.from(original.subarray(second.offset, second.offset + second.length));
  slice[0] = slice[0]! ^ 1;
  const wrong = hash(Buffer.concat([Buffer.from(second.nonce,"hex"),slice]));
  const bad = await answer(node,second.challenge_id,wrong);
  assert.deepEqual(await bad.json(),{challenge_id:second.challenge_id,result:"failed",backup_verified:false});
  assert.equal((await answer(node,second.challenge_id,digest)).status,409);
  assert.equal(await count(),1);
  const backups = await pool.query("SELECT status,consecutive_failures FROM node_backups ORDER BY consecutive_failures");
  assert.deepEqual(backups.rows,[{status:"verified",consecutive_failures:0},{status:"failed",consecutive_failures:1}]);

  // Even an app-role caller forging a positive comparison must consume the
  // reference as failed, without exposing the trusted answer in a DB error.
  await buildBank(db, snapshot.id, dir.path, 1);
  const remaining = competitors[last.findIndex(r=>r.status===409)]!;
  const another = await (await issue(remaining)).json();
  assert.ok(another.challenge_id);
  const forged = await app.execute(sql`SELECT public.finish_challenge(
    ${remaining.key}, ${another.challenge_id}::uuid, repeat('0',64), true) AS verdict`);
  assert.equal(forged.rows[0]?.verdict, "failed");
  assert.deepEqual((await pool.query(`SELECT c.status,c.response_digest,b.consecutive_failures FROM verification_challenges c
    JOIN node_backups b USING(node_id,file_id) WHERE c.id=$1`,[another.challenge_id])).rows,
    [{status:"failed",response_digest:"0".repeat(64),consecutive_failures:1}]);
  const fourth = contributor();
  assert.equal((await nodeWrite(app,origin,fourth.request(register,{capacity_bytes:10000}),register)).status,201);
  await buildBank(db, snapshot.id, dir.path, 1);
  const next = await (await issue(fourth)).json();
  const correct = hash(Buffer.concat([Buffer.from(next.nonce,"hex"), original.subarray(next.offset,next.offset+next.length)]));
  assert.equal((await app.execute(sql`SELECT public.finish_challenge(
    ${fourth.key}, ${next.challenge_id}::uuid, ${correct}, false) AS verdict`)).rows[0]?.verdict, "failed");
  assert.equal(await count(), 1);
});

test("an outstanding challenge already expired at upgrade cannot pass", async t => {
  const node = contributor();
  const id = randomUUID(), file = randomUUID(), snapshot = randomUUID(), actor = randomUUID();
  const lazy = contributor(), retry = contributor(), early = contributor(), due = contributor();
  const bytes = Buffer.from("x");
  const nonce = randomBytes(32);
  const digest = hash(Buffer.concat([nonce,bytes]));
  const { app, pool } = await testPostgres(t, async old => {
    await old.query("INSERT INTO models(hf_repo_id,display_name,publisher) VALUES ('org/test','test','org')");
    await old.query("INSERT INTO model_snapshots(id,model_id,hf_commit_sha) SELECT $1,id,repeat('a',40) FROM models",[snapshot]);
    await old.query(`INSERT INTO model_files(id,snapshot_id,path,size_bytes,is_lfs,sha256,sha256_source)
      VALUES ($1,$2,'file',1,true,$3,'hf_lfs')`,[file,snapshot,hash(bytes)]);
    await old.query("UPDATE model_snapshots SET sealed_at=now()");
    await old.query("INSERT INTO nodes(id,auth_method,ed25519_public_key) VALUES ($1,'ed25519',$2)",[actor,node.key]);
    await old.query("INSERT INTO node_backups(node_id,file_id) VALUES ($1,$2)",[actor,file]);
    await old.query(`INSERT INTO verification_challenges
      (id,file_id,node_id,"offset",length,nonce,expected_digest,reference_source,status,issued_at,expires_at)
      VALUES ($1,$2,$3,0,1,$4,$5,'precomputed','issued',now()-interval '11 minutes',now()-interval '1 minute')`,
      [id,file,actor,nonce.toString("hex"),digest]);
    for (const [user, failures] of [[lazy,1],[retry,0]] as const) {
      const key = randomUUID();
      await old.query("INSERT INTO nodes(id,auth_method,ed25519_public_key) VALUES ($1,'ed25519',$2)",[key,user.key]);
      await old.query("INSERT INTO node_backups(node_id,file_id,consecutive_failures) VALUES ($1,$2,$3)",[key,file,failures]);
      const n = randomBytes(32);
      await old.query(`INSERT INTO verification_challenges
        (file_id,node_id,"offset",length,nonce,expected_digest,reference_source,status,issued_at,expires_at)
        VALUES ($1,$2,0,1,$3,$4,'precomputed','issued',now()-interval '21 minutes',now()-interval '11 minutes')`,
        [file,key,n.toString("hex"),hash(Buffer.concat([n,bytes]))]);
    }
    for (const [user,hours] of [[early,167],[due,169]] as const) {
      const key=randomUUID(), proof=randomUUID(), secret=randomBytes(32);
      await old.query("INSERT INTO nodes(id,auth_method,ed25519_public_key) VALUES ($1,'ed25519',$2)",[key,user.key]);
      await old.query("INSERT INTO node_backups(node_id,file_id) VALUES ($1,$2)",[key,file]);
      await old.query(`INSERT INTO verification_challenges
        (id,file_id,node_id,"offset",length,nonce,expected_digest,reference_source,status,issued_at,expires_at)
        SELECT $1,$2,$3,0,1,$4,$5,'precomputed','issued',stamp,stamp+interval '10 minutes'
        FROM (SELECT now()-interval '1 hour'*$6 AS stamp) a`,
        [proof,file,key,secret.toString("hex"),hash(Buffer.concat([secret,bytes])),hours]);
      await old.query(`UPDATE verification_challenges SET status='passed',response_digest=expected_digest,
        responded_at=issued_at+interval '1 minute' WHERE id=$1`,[proof]);
      const draw=randomBytes(32);
      await old.query(`INSERT INTO verification_challenges(file_id,"offset",length,nonce,expected_digest,reference_source,status)
        VALUES ($1,0,1,$2,$3,'precomputed','banked')`,[file,draw.toString("hex"),hash(Buffer.concat([draw,bytes]))]);
    }
    const n = randomBytes(32);
    await old.query(`INSERT INTO verification_challenges(file_id,"offset",length,nonce,expected_digest,reference_source,status)
      VALUES ($1,0,1,$2,$3,'precomputed','banked')`,[file,n.toString("hex"),hash(Buffer.concat([n,bytes]))]);
  });
  await pool.query("UPDATE nodes SET capacity_bytes=1");
  const result = await challengeWrite(app,origin,node.request(verify,{challenge_id:id,digest}),verify);
  assert.deepEqual(await result.json(),{challenge_id:id,result:"failed",reason:"expired",backup_verified:false});
  assert.equal((await pool.query("SELECT status FROM verification_challenges WHERE id=$1",[id])).rows[0].status,"expired");
  assert.equal((await pool.query("SELECT status FROM node_backups WHERE node_id=$1",[actor])).rows[0].status,"failed");
  const issue = (user: typeof lazy) => challengeWrite(app,origin,user.request(ask,{file_id:file}),ask);
  assert.equal((await issue(lazy)).status,429);
  assert.deepEqual((await pool.query(`SELECT c.status, b.consecutive_failures, b.last_failed_at=c.expires_at AS exact
    FROM verification_challenges c JOIN node_backups b USING(node_id,file_id) JOIN nodes n ON n.id=b.node_id
    WHERE n.ed25519_public_key=$1`,[lazy.key])).rows,[{status:"expired",consecutive_failures:2,exact:true}]);
  assert.equal((await issue(retry)).status,200);
  const tooSoon=await issue(early);
  assert.equal(tooSoon.status,429);
  assert.equal((await tooSoon.json()).error,"recent_pass");
  assert.equal((await pool.query("SELECT FROM verification_challenges WHERE status='banked'")).rowCount,2);
  assert.equal((await issue(due)).status,200);
});

test("issuance limits apply across files and fresh keys before spending references", async t => {
  const { app, pool, db } = await testPostgres(t);
  const dir = await mkdtempDisposable(join(tmpdir(), "quotas-"));
  t.after(() => dir.remove());
  const siblings = await Promise.all(Array.from({length:5}, async (_, i) => {
    const data = randomBytes(2);
    const rfilename = String(i);
    await writeFile(join(dir.path,rfilename),data);
    return {rfilename, size:2, blobId:"b".repeat(40), lfs:{size:2,sha256:hash(data)}};
  }));
  await saveRevision(db, parseRevision({repo:"org/test",originCountry:"US"},{
    id:"org/test", sha:"a".repeat(40), siblings,
  }));
  const [snapshot] = await db.select().from(modelSnapshots);
  assert.ok(snapshot);
  const files = await db.select().from(modelFiles);
  await buildBank(db,snapshot.id,dir.path,10);
  const node = contributor();
  const issue = (id:string, user = node) => challengeWrite(app,origin,user.request(ask,{file_id:id}),ask);
  const capacity = "/api/nodes/capacity";
  const resize = async (capacity_bytes:number) => assert.equal((await nodeWrite(app,origin,
    node.request(capacity,{capacity_bytes}),capacity)).status,200);
  assert.equal((await nodeWrite(app,origin,node.request(register,{capacity_bytes:2}),register)).status,201);
  const invalid = await pool.query(`INSERT INTO model_snapshots(model_id,hf_commit_sha)
    SELECT id,repeat('d',40) FROM models RETURNING id`);
  const bad = await pool.query(`INSERT INTO model_files(snapshot_id,path,size_bytes,is_lfs,git_blob_sha1)
    SELECT $1,x::text,x,false,repeat('a',40) FROM unnest(ARRAY[0,2,9007199254740992]::bigint[]) x
    RETURNING id,size_bytes`,[invalid.rows[0].id]);
  assert.equal(bad.rowCount,3);
  for (const f of bad.rows) assert.equal((await issue(f.id)).status,404);
  await pool.query("UPDATE model_snapshots SET sealed_at=now() WHERE id=$1",[invalid.rows[0].id]);
  for (const f of bad.rows) if (f.size_bytes !== "2") assert.equal((await issue(f.id)).status,404);

  await resize(0);
  assert.equal((await (await issue(files[0]!.id)).json()).error,"insufficient_capacity");
  await resize(2);
  assert.equal((await issue(files[0]!.id)).status,200);
  assert.equal((await (await issue(files[1]!.id)).json()).error,"insufficient_capacity");
  await resize(10);
  const burst = await Promise.all(files.slice(1).map(f => issue(f.id)));
  assert.deepEqual(burst.map(r=>r.status).sort(),[200,200,200,429]);
  assert.equal((await pool.query("SELECT FROM verification_challenges WHERE status='issued'")).rowCount,4);

  const fresh = await Promise.all(Array.from({length:8}, async () => {
    const user = contributor();
    assert.equal((await nodeWrite(app,origin,user.request(register,{capacity_bytes:2}),register)).status,201);
    return (await issue(files[0]!.id,user)).status;
  }));
  assert.deepEqual(fresh.sort(),[200,200,200,200,200,200,200,429]);
  assert.equal((await pool.query("SELECT FROM verification_challenges WHERE status='banked' AND file_id=$1",[files[0]!.id])).rowCount,2);
});
