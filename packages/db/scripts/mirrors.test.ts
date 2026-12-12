import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {catalogRead} from "../catalog";
import {advertise,mirrorBase} from "../mirrors";
import {testPostgres} from "./test-postgres";
import {profileSigner} from "./profile-fixture";
import {saveRevision,parseRevision} from "./huggingface";

test("signed mirror ads require independent verification, expire and respect policy",async t=>{
  const {app,db,pool}=await testPostgres(t);
  const origin="https://example.org";
  const owner=profileSigner();
  const url="https://mirror.example.org/pin/";
  for(const bad of ["http://a.org","https://127.0.0.1","https://foo.internal","https://user@a.org","https://a.org/../x","https://a.org/?key=x","https://a.org:45","https://a.org/%2f"])
    assert.equal(mirrorBase(bad),undefined);
  for(const license of ["mit","gemma","lfm1.0"]){
    const repo="lab/"+license;
    await saveRevision(db,parseRevision({repo,originCountry:"US"},{id:repo,sha:"a".repeat(40),cardData:{license},
      siblings:[{rfilename:"file",size:3,blobId:"b".repeat(40),lfs:{size:3,sha256:createHash("sha256").update("abc").digest("hex")}}]}));
  }
  const list=async()=> (await (await catalogRead(app,new Request(origin+"/api/models"),"models")).json()).models;
  const models=await list();
  const m=models.find((x:{redistribution_allowed:boolean})=>x.redistribution_allowed);
  const get=async()=> (await (await catalogRead(app,new Request(origin+"/api/models/"+m.id),"model")).json()).snapshots[0];
  async function signed(snapshot_id:string){
    const r=owner.signed(origin,{snapshot_id,mirror_url:url,provider_label:"Group"},undefined,"/api/mirrors");
    return new Request(origin+"/api/mirrors",{method:"POST",headers:r.headers,body:await r.text()});
  }
  const id=m.snapshots[0].id;
  assert.equal((await advertise(app,origin,await signed(id))).status,401);
  await pool.query("INSERT INTO nodes(auth_method,ed25519_public_key) VALUES('ed25519',$1)",[owner.key]);
  for(const row of models)if(row.id!==m.id){
    assert.doesNotMatch(JSON.stringify(row),/mirrors|magnet|infohash|active_seeders/);
    assert.equal((await advertise(app,origin,await signed(row.snapshots[0].id))).status,409);
  }
  const r=await signed(id);
  assert.equal((await advertise(app,origin,r.clone())).status,202);
  assert.equal((await advertise(app,origin,r)).status,409);
  assert.deepEqual((await get()).mirrors,[]);
  await pool.query("UPDATE snapshot_mirrors SET status='active',verified_at=now()");
  assert.deepEqual((await get()).mirrors,[url]);
  await pool.query("UPDATE snapshot_mirrors SET verified_at=now()-interval '8 days'");
  assert.deepEqual((await get()).mirrors,[]);
  await pool.query("UPDATE snapshot_mirrors SET verified_at=now()");
  await pool.query("UPDATE models SET redistribution_allowed=false");
  assert.doesNotMatch(JSON.stringify(await get()),/mirrors|magnet|infohash|active_seeders/);
});
