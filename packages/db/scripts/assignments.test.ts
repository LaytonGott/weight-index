import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { assignmentWrite } from "../assignments";
import { nodeWrite } from "../api";
import { challengeWrite } from "../challenges";
import { seedingWrite } from "../seeding";
import { buildBank } from "./bank";
import { parseRevision, saveRevision } from "./huggingface";
import { testPostgres } from "./test-postgres";

const origin = "https://registry.example";
const path = "/api/assignments/";
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

test("signed plans serialize competing reservations without counting them as copies", {timeout:90000}, async t => {
  const {db,pool,app} = await testPostgres(t);
  const dir = await mkdtempDisposable(join(tmpdir(),"assign-"));
  t.after(()=>dir.remove());
  async function seed(name:string, size:number, bank=true, sha="a") {
    const repo="org/"+name;
    const bytes=randomBytes(size);
    await saveRevision(db,parseRevision({repo,originCountry:"US"},{
      id:repo,sha:sha.repeat(40),siblings:[{rfilename:"weights",size,blobId:"b".repeat(40),lfs:{size,sha256:digest(bytes)}}],
    }));
    const {rows:[file]}=await pool.query(`SELECT s.id,f.id AS file FROM model_files f JOIN model_snapshots s ON s.id=f.snapshot_id
      JOIN models m ON m.id=s.model_id WHERE m.hf_repo_id=$1 AND s.hf_commit_sha=m.current_hf_commit_sha`,[repo]);
    await writeFile(join(dir.path,"weights"),bytes);
    if (bank) await buildBank(db,file.id,dir.path,8);
    return {id:String(file.id),file:String(file.file),bytes};
  }

  async function member(capacity=8) {
    const pair=generateKeyPairSync("ed25519");
    const key=pair.publicKey.export({type:"spki",format:"der"}).subarray(-32).toString("hex");
    function request(target:string,input:object|string) {
      const body=typeof input==="string"?input:JSON.stringify(input);
      const nonce=randomBytes(32).toString("hex"), ts=Math.floor(Date.now()/1000);
      const msg=["weight-index/v2",origin,"POST",target,ts,nonce,digest(Buffer.from(body))].join("\n");
      const sig=sign(null,Buffer.from(msg),pair.privateKey).toString("hex");
      return new Request(origin+target,{method:"POST",body,headers:{"content-type":"application/json",
        authorization:`Ed25519 key=${key},ts=${ts},nonce=${nonce},sig=${sig}`}});
    }
    const resize=async (capacity_bytes:number, target:"/api/nodes/register"|"/api/nodes/capacity"="/api/nodes/capacity")=>
      nodeWrite(app,origin,request(target,{capacity_bytes}),target);
    const registration=await resize(capacity,"/api/nodes/register");
    assert.equal(registration.status,201);
    const id=(await registration.json()).node_id;
    const reserve=(snapshot_id:string)=>assignmentWrite(app,origin,request(path+"reserve",{snapshot_id}),"reserve");
    const release=(reservation_id:string)=>assignmentWrite(app,origin,request(path+"release",{reservation_id}),"release");
    const recommend=async ()=>{
      const result=await assignmentWrite(app,origin,request(path+"recommend",{}),"recommend");
      assert.equal(result.status,200);
      assert.equal(result.headers.get("cache-control"),"private, no-store");
      const raw=await result.text();
      assert.doesNotMatch(raw,/node_id|nonce|expected_digest|magnet|infohash|ed25519/);
      return JSON.parse(raw);
    };
    const ask="/api/challenges/request", answer="/api/challenges/verify";
    const issue=(file_id:string)=>challengeWrite(app,origin,request(ask,{file_id}),ask);
    const prove=async (item:Awaited<ReturnType<typeof seed>>)=>{
      const proof=await (await issue(item.file)).json();
      assert.equal(proof.file_id,item.file);
      const body={challenge_id:proof.challenge_id,digest:digest(Buffer.concat([Buffer.from(proof.nonce,"hex"),item.bytes]))};
      const verdict=await challengeWrite(app,origin,request(answer,body),answer);
      assert.equal((await verdict.json()).backup_verified,true);
    };
    return {id,request,reserve,release,recommend,resize,issue,prove};
  }

  const a=await seed("small",5), b=await seed("medium",6);
  const big=await seed("large",9), unavailable=await seed("emptybank",3,false);
  const owner=await member(), other=await member();
  const reportPath="/api/seeding/report";
  const reportData={snapshot_id:a.id,bt_v2_infohash:"f".repeat(64)};
  for (const malformed of [{...reportData,tr:"tracker"},{...reportData,bt_v2_infohash:"A".repeat(64)},
    JSON.stringify(reportData).replace("snapshot_id","snap\\u0073hot_id"),
    JSON.stringify(reportData).replace("{",`{"snapshot_id":"${a.id}",`)]) {
    const rejected=await seedingWrite(app,origin,owner.request(reportPath,malformed),"report");
    assert.equal(rejected.status,400);
    assert.equal((await rejected.json()).error,"invalid_report");
  }
  const wrongPath=owner.request(reportPath,reportData);
  wrongPath.headers.set("authorization",owner.request("/api/seeding/stop",reportData).headers.get("authorization")!);
  assert.equal((await seedingWrite(app,origin,wrongPath,"report")).status,401);
  assert.equal((await seedingWrite(app,origin,owner.request("/api/seeding/stop",reportData),"stop")).status,400);
  const count=async()=>Number((await pool.query("SELECT sum(verified_backup_count) AS n FROM verified_backup_counts")).rows[0].n);
  assert.deepEqual((await owner.recommend()).recommendations.map((r:{snapshot_id:string})=>r.snapshot_id),[a.id,b.id]);
  assert.equal((await owner.reserve(big.id)).status,409);
  assert.equal((await owner.reserve(unavailable.id)).status,409);
  assert.equal((await owner.reserve(randomUUID())).status,404);
  const bad=owner.request(path+"reserve",{snapshot_id:a.id});
  bad.headers.set("authorization",other.request(path+"reserve",{snapshot_id:b.id}).headers.get("authorization")!);
  assert.equal((await assignmentWrite(app,origin,bad,"reserve")).status,401);
  for (const input of [{snapshot_id:a.id,node_id:other.id}, {snapshot_id:"bad"},
    `{"snap\\u0073hot_id":"${a.id}"}`, `{"snapshot_id":"${a.id}","snapshot_id":"${a.id}"}`])
    assert.equal((await assignmentWrite(app,origin,owner.request(path+"reserve",input),"reserve")).status,400);
  const replay=owner.request(path+"recommend",{});
  assert.equal((await assignmentWrite(app,origin,replay.clone(),"recommend")).status,200);
  assert.equal((await (await assignmentWrite(app,origin,replay,"recommend")).json()).error,"replayed");
  const race=await Promise.all([owner.reserve(a.id),owner.reserve(b.id)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[201,409]);
  const hold=await race.find(r=>r.status===201)!.json();
  assert.ok(Date.parse(hold.expires_at)>Date.now()+47*3600000);
  assert.equal((await owner.recommend()).reservations[0].reservation_id,hold.reservation_id);
  assert.deepEqual((await owner.recommend()).recommendations,[]);
  assert.equal((await (await owner.reserve(hold.snapshot_id)).json()).error,"already_reserved");
  assert.equal((await other.release(hold.reservation_id)).status,404);
  assert.equal(await count(),0);
  assert.equal((await (await owner.issue(hold.snapshot_id===a.id?b.file:a.file)).json()).error,"insufficient_capacity");
  assert.equal((await owner.release(hold.reservation_id)).status,200);
  assert.equal((await owner.release(hold.reservation_id)).status,404);
  assert.equal((await owner.reserve(a.id)).status,201);
  assert.equal((await other.recommend()).recommendations[0].snapshot_id,b.id);
  const third=await member();
  assert.equal((await third.reserve(b.id)).status,201);
  assert.equal((await other.recommend()).recommendations[0].snapshot_id,a.id);
  await pool.query("UPDATE reservations SET reserved_at=now()-interval '47 hours',expires_at=now()+interval '1 hour' WHERE snapshot_id=$1",[b.id]);
  assert.equal((await other.recommend()).recommendations[0].snapshot_id,b.id);
  await pool.query("UPDATE reservations SET reserved_at=now()-interval '49 hours',expires_at=now()-interval '1 hour'");
  assert.equal((await owner.recommend()).reservations.length,0);
  assert.equal((await owner.reserve(b.id)).status,201);
  assert.equal((await owner.resize(6)).status,200);
  assert.equal((await owner.recommend()).reservations[0].snapshot_id,b.id);
  assert.equal((await owner.resize(0)).status,200);
  assert.deepEqual(await owner.recommend(),{recommendations:[],reservations:[]});
  assert.equal((await owner.resize(5)).status,200);
  assert.equal((await owner.reserve(a.id)).status,201);
  await owner.prove(a);
  assert.equal(await count(),1);
  assert.deepEqual(await owner.recommend(),{recommendations:[],reservations:[]});
  await owner.resize(20);
  assert.equal((await owner.reserve(a.id)).status,409);
  assert.equal((await other.reserve(a.id)).status,201);
  const contenders=await Promise.all([member(),member(),member()]);
  const attempts=await Promise.all(contenders.map(user=>user.reserve(a.id)));
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,409,409]);
  assert.equal(await count(),1);
  assert.equal((await pool.query("SELECT FROM reservations WHERE snapshot_id=$1",[a.id])).rowCount,2);
  await seed("small",5,true,"c");
  assert.equal((await other.recommend()).reservations.length,0);
  assert.equal((await other.reserve(a.id)).status,404);
  assert.equal((await app.execute(sql`SELECT has_table_privilege(current_user,'reservations','SELECT,INSERT,UPDATE,DELETE') AS direct`)).rows[0]?.direct,false);
  assert.equal((await other.reserve(b.id)).status,201);
  assert.equal((await pool.query("SELECT FROM reservations WHERE node_id=$1",[other.id])).rowCount,1);
  await pool.query("UPDATE nodes SET status='suspended' WHERE id=$1",[other.id]);
  assert.equal((await other.reserve(b.id)).status,401);
  assert.equal((await pool.query("SELECT FROM reservations WHERE node_id=$1",[other.id])).rowCount,0);

  const planner=await member(1000);
  const slots=[];
  for (let i=0;i<11;i++) slots.push(await seed("slot"+i,2));
  for (const item of slots.slice(0,10)) assert.equal((await planner.reserve(item.id)).status,201);
  assert.equal((await planner.reserve(slots[10]!.id)).status,409);
  const full=await planner.recommend();
  assert.equal(full.reservations.length,10);
  assert.deepEqual(full.recommendations,[]);

  // Both fixtures have a genuine reference for their only nonempty file.
  // Only the checksum and file-count rules should make them ineligible.
  const emptyHash=digest(Buffer.alloc(0));
  for (const n of [1,10000]) {
    const repo="org/exclusion"+n;
    const snapshot=randomUUID();
    const payload=Buffer.from("z");
    const model=await pool.query(`INSERT INTO models(hf_repo_id,publisher,display_name,current_hf_commit_sha)
      VALUES ($1,'org','exclusion',repeat('a',40)) RETURNING id`,[repo]);
    await pool.query("INSERT INTO model_snapshots(id,model_id,hf_commit_sha) VALUES ($1,$2,repeat('a',40))",[snapshot,model.rows[0].id]);
    const main=await pool.query(`INSERT INTO model_files(snapshot_id,path,size_bytes,is_lfs,sha256,sha256_source)
      VALUES ($1,'main',1,true,$2,'hf_lfs') RETURNING id`,[snapshot,digest(payload)]);
    if (n===1) {
      await pool.query(`INSERT INTO model_files(snapshot_id,path,size_bytes,is_lfs,git_blob_sha1)
        VALUES ($1,'empty',0,false,$2)`,[snapshot,createHash("sha1").update("blob 0\0").digest("hex")]);
    } else {
      await pool.query(`INSERT INTO model_files(snapshot_id,path,size_bytes,is_lfs,sha256,sha256_source)
        SELECT $1,'empty'||i,0,true,$2,'hf_lfs' FROM generate_series(1,10000) i`,[snapshot,emptyHash]);
    }
    await pool.query("UPDATE model_snapshots SET sealed_at=now() WHERE id=$1",[snapshot]);
    const nonce=randomBytes(32);
    await pool.query(`INSERT INTO verification_challenges(file_id,"offset",length,nonce,expected_digest,reference_source,status)
      VALUES ($1,0,1,$2,$3,'precomputed','banked')`,[main.rows[0].id,nonce.toString("hex"),digest(Buffer.concat([nonce,payload]))]);
    assert.equal((await third.reserve(snapshot)).status,409);
  }

  const scarce=await seed("scarce",1,true);
  await third.prove(scarce);
  for (let i=0;i<6;i++) assert.equal((await (await member()).issue(scarce.file)).status,200);
  assert.equal((await pool.query("SELECT FROM verification_challenges WHERE file_id=$1 AND status='banked'",[scarce.file])).rowCount,1);
  assert.equal((await (await member()).reserve(scarce.id)).status,409);
});
