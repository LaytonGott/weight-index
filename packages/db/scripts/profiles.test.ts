import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBank } from "./bank";
import { parseRevision, saveRevision } from "./huggingface";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { catalogRead } from "../catalog";
import { profileWrite, activityRead } from "../profiles";
import { testPostgres } from "./test-postgres";
import { profileSigner } from "./profile-fixture";

test("profile consent is owner-only, versioned and never lists private identities",async t=>{
  const {pool,app}=await testPostgres(t);
  const owner=profileSigner(), stranger=profileSigner();
  const origin="https://registry.example";
  const send=async(request:Request,status=200)=>{
    const response=await profileWrite(app,origin,request);
    assert.equal(response.status,status);
    assert.equal(response.headers.get("cache-control"),"private, no-store");
    return response.json();
  };
  const read=async(query="",status=200)=>{
    const response=await activityRead(app,new Request(origin+"/api/activity"+query));
    assert.equal(response.status,status);
    if (status===200) {
      assert.equal(response.headers.get("cache-control"),"no-store");
      assert.deepEqual(await response.json(),{events:[]});
    }
  };
  await send(owner.signed(origin,{}),401);
  for (const actor of [owner,stranger]) await pool.query(
    "INSERT INTO nodes(auth_method,ed25519_public_key) VALUES('ed25519',$1)",[actor.key]);
  const state=await send(owner.signed(origin,{}));
  assert.equal(state.profile_id,null);
  assert.deepEqual(Object.keys(state).sort(),["profile_id","revision"]);
  const revision=state.revision;
  const held=await pool.connect();
  try {
    await held.query("BEGIN");
    await held.query("SELECT FROM nodes WHERE ed25519_public_key=$1 FOR UPDATE",[owner.key]);
    const reader=await pool.connect();
    try {
      await reader.query("BEGIN");
      await reader.query("SET LOCAL lock_timeout='1s'");
      await reader.query("SET LOCAL ROLE weight_index_app");
      const result=await reader.query("SELECT profile_setting($1,NULL,NULL) AS setting",[owner.key]);
      assert.deepEqual(result.rows[0].setting,state);
    } finally { await reader.query("ROLLBACK"); reader.release(); }
  } finally { await held.query("ROLLBACK"); held.release(); }
  const publish={revision,visible:true};
  const hide={revision,visible:false};
  const first=owner.signed(origin,publish), delayed=owner.signed(origin,publish);
  const changed=new Request(first.clone(),{body:JSON.stringify(hide)});
  await send(changed,401);
  await send(owner.signed(origin,publish,Math.floor(Date.now()/1000)-305),401);
  await send(owner.signed(origin,publish,undefined,"/api/nodes/register"),401);
  for(const bad of [[],{visible:true},{...publish,visible:"true"},{...publish,node_id:randomUUID()},
    {...publish,label:"arbitrary"},{...publish,profile_id:randomUUID()},
    `{"revision":"${revision}","visible":false,"visible":true}`,
    `{"revision":"${revision}","vis\\u0069ble":true}`])
    assert.equal((await send(owner.signed(origin,bad),400)).error,"invalid_profile");
  assert.equal((await send(stranger.signed(origin,publish),409)).error,"profile_changed");
  assert.deepEqual(await send(owner.signed(origin,{})),state);
  const replay=first.clone();
  const visible=await send(first);
  assert.match(visible.profile_id,/^[a-f0-9-]{36}$/);
  assert.notEqual(visible.revision,revision);
  assert.equal((await send(replay,409)).error,"replayed");
  await read();
  await read("?profile_id="+visible.profile_id);
  for(const q of ["?profile_id=1","?limit=0","?profile_id="+randomUUID()+"&profile_id="+randomUUID(),
    "?node_id="+randomUUID(),"?profile_id="+randomUUID()+"&count=true"]) await read(q,400);
  const hidden=await send(owner.signed(origin,{...hide,revision:visible.revision}));
  assert.equal(hidden.profile_id,null);
  assert.equal((await send(delayed,409)).error,"profile_changed");
  await read("?profile_id="+visible.profile_id);
  const requests=await Promise.all([true,false].map(visible=>profileWrite(app,origin,
    owner.signed(origin,{revision:hidden.revision,visible}))));
  assert.deepEqual(requests.map(r=>r.status).sort(),[200,409]);
  const current=await send(owner.signed(origin,{}));
  const again=await send(owner.signed(origin,{revision:current.revision,visible:true}));
  assert.ok(again.profile_id && again.profile_id!==visible.profile_id);
  const repeated=await send(owner.signed(origin,{revision:again.revision,visible:true}));
  assert.equal(repeated.profile_id,again.profile_id);
  await assert.rejects(pool.query("UPDATE profile_settings SET visible_since=NULL WHERE profile_id IS NOT NULL"),{code:"23514"});
  assert.deepEqual((await app.execute(sql`SELECT
    has_table_privilege(current_user,'profile_settings','SELECT') AS can_read,
    has_table_privilege(current_user,'profile_settings','UPDATE') AS can_write,
    has_function_privilege('weight_index_verifier','profile_setting(text,uuid,boolean)','EXECUTE') AS verifier`)).rows,
    [{can_read:false,can_write:false,verifier:false}]);
  await pool.query("UPDATE nodes SET status='suspended' WHERE ed25519_public_key=$1",[owner.key]);
  await send(owner.signed(origin,{}),401);
  assert.equal((await pool.query("SELECT FROM profile_settings WHERE profile_id IS NOT NULL")).rowCount,0);
  await pool.query("UPDATE nodes SET status='active'");
  assert.equal((await send(owner.signed(origin,{}))).profile_id,null);
  assert.equal((await send(stranger.signed(origin,{}))).profile_id,null);
});

test("activity excludes mixed consent, incomplete, superseded and hidden copies before limiting",async t=>{
  const {db,pool,app}=await testPostgres(t);
  const root=await mkdtempDisposable(join(tmpdir(),"activity-"));
  t.after(()=>root.remove());
  const origin="https://registry.example";
  const actor=profileSigner(),other=profileSigner();
  for(const {key} of [actor,other]) await pool.query(
    "INSERT INTO nodes(auth_method,ed25519_public_key,capacity_bytes) VALUES('ed25519',$1,500)",[key]);
  const paths=["a","b"];
  const hash=(data:Buffer)=>createHash("sha256").update(data).digest("hex");
  for(const path of paths) await writeFile(join(root.path,path),path);
  async function seed(name:string,commit="a") {
    const repo="fixture/"+name;
    await saveRevision(db,parseRevision({repo,originCountry:"US"},{
      id:repo,sha:commit.repeat(40),siblings:paths.map(path=>({rfilename:path,size:1,blobId:"d".repeat(40),
        lfs:{size:1,sha256:hash(Buffer.from(path))}})),
    }));
    const files=await pool.query(`SELECT f.id,f.snapshot_id,f.path FROM model_files f JOIN model_snapshots s ON s.id=f.snapshot_id
      JOIN models m ON m.id=s.model_id AND s.hf_commit_sha=m.current_hf_commit_sha WHERE m.hf_repo_id=$1 ORDER BY f.path`,[repo]);
    await buildBank(db,files.rows[0].snapshot_id,root.path,4);
    return files.rows;
  }
  const prove=async(file:{id:string,path:string},key=actor.key,afterIssue?:()=>Promise<void>)=>{
    const {rows:[{challenge}]}=await pool.query("SELECT issue_challenge($1,$2) AS challenge",[key,file.id]);
    assert.equal(challenge.file_id,file.id);
    await afterIssue?.();
    const digest=hash(Buffer.concat([Buffer.from(challenge.nonce,"hex"),Buffer.from(file.path)]));
    const result=await pool.query("SELECT finish_challenge($1,$2,$3,true) AS verdict",[key,challenge.challenge_id,digest]);
    assert.equal(result.rows[0].verdict,"passed");
  };
  const consent=async(user:typeof actor,visible:boolean)=>{
    const state=await (await profileWrite(app,origin,user.signed(origin,{}))).json();
    const response=await profileWrite(app,origin,user.signed(origin,{revision:state.revision,visible}));
    assert.equal(response.status,200);
    return (await response.json()).profile_id;
  };
  async function read(id?:string) {
    const url=origin+"/api/activity"+(id?"?profile_id="+id:"");
    const response=await activityRead(app,new Request(url));
    assert.equal(response.status,200);
    const body=await response.json();
    assert.deepEqual(Object.keys(body),["events"]);
    for (const event of body.events) {
      assert.deepEqual(Object.keys(event).sort(),["hf_repo_id","profile_id","verified_day"]);
      assert.match(event.verified_day,/^\d{4}-\d{2}-\d{2}$/);
    }
    return body.events as {profile_id:string,hf_repo_id:string}[];
  }
  const [early,late]=await seed("mixed");
  await prove(early);
  const id=await consent(actor,true);
  await prove(late);
  assert.deepEqual(await read(),[]);
  const mixed=await seed("inflight");
  await consent(actor,false);
  let activeId="";
  await prove(mixed[0],actor.key,async()=>{activeId=await consent(actor,true);});
  assert.notEqual(activeId,id);
  await prove(mixed[1]);
  assert.equal((await pool.query("SELECT verified_backup_count FROM verified_backup_counts WHERE snapshot_id=$1",[mixed[0].snapshot_id])).rows[0].verified_backup_count,"1");
  assert.deepEqual(await read(),[]);
  const pair=await seed("current");
  await prove(pair[0]);
  assert.deepEqual(await read(),[]);
  await prove(pair[1]);
  assert.equal((await read())[0]?.profile_id,activeId);
  const second=await consent(other,true);
  for(const file of pair) await prove(file,other.key);
  assert.equal((await read()).length,2);
  assert.deepEqual((await read(second)).map(e=>e.profile_id),[second]);
  await seed("current","b");
  assert.deepEqual(await read(),[]);
  for(let i=0;i<21;i++) {
    const files=await seed("row"+String(i).padStart(2,"0"));
    for(const file of files) await prove(file);
  }
  const limited=await read();
  assert.equal(limited.length,20);
  assert.equal(new Set(limited.map(e=>e.hf_repo_id)).size,20);
  assert.ok(limited.every(e=>e.profile_id===activeId && e.hf_repo_id.startsWith("fixture/row")));
  assert.deepEqual(await read(second),[]);
  const totals=async()=>{
    const response=await catalogRead(app,new Request(origin+"/api/stats"),"stats");
    const stats=await response.json();
    delete stats.generated_at;
    return stats;
  };
  const before=await totals();
  assert.equal(before.verified_backups,23);
  await consent(actor,false);
  assert.deepEqual(await totals(),before);
  assert.deepEqual(await read(activeId),[]);
  assert.deepEqual(await read(id),[]);
  assert.deepEqual(await read(),[]);
  const renewed=await consent(actor,true);
  assert.notEqual(id,renewed);
  assert.notEqual(activeId,renewed);
  assert.deepEqual(await read(renewed),[]);
});

test("activity uses latest evidence and filters by contributor before the day-ordered limit",async t=>{
  const file=randomUUID(), snapshot=randomUUID();
  const older=randomUUID(), yesterday=randomUUID(), privateId=randomUUID();
  const bytes=Buffer.from("x");
  const hash=(data:Buffer)=>createHash("sha256").update(data).digest("hex");
  const profiles=new Map<string,string>();
  // Upgrade dated proof history through the same pre-clock schema as catalog tests.
  const {pool,app}=await testPostgres(t,async old=>{
    await old.query("INSERT INTO models(hf_repo_id,publisher,display_name) VALUES('fixture/time','fixture','time')");
    await old.query("INSERT INTO model_snapshots(id,model_id,hf_commit_sha) SELECT $1,id,repeat('a',40) FROM models",[snapshot]);
    await old.query(`INSERT INTO model_files(id,snapshot_id,path,size_bytes,is_lfs,sha256,sha256_source)
      VALUES ($1,$2,'file',1,true,$3,'hf_lfs')`,[file,snapshot,hash(bytes)]);
    await old.query("UPDATE model_snapshots SET sealed_at=now()");
    async function proof(node:string,days:number,status:"passed"|"expired"|"failed") {
      const nonce=randomBytes(32),id=randomUUID();
      const digest=hash(Buffer.concat([nonce,bytes]));
      await old.query(`INSERT INTO verification_challenges
        (id,file_id,node_id,"offset",length,nonce,expected_digest,reference_source,status,issued_at,expires_at)
        SELECT $1,$2,$3,0,1,$4,$5,'precomputed','issued',stamp,stamp+interval '10 minutes'
        FROM (SELECT date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 day'*$6 AS stamp) a`,
        [id,file,node,nonce.toString("hex"),digest,days]);
      if (status==="expired") await old.query("UPDATE verification_challenges SET status='expired' WHERE id=$1",[id]);
      else await old.query(`UPDATE verification_challenges SET status=$2,response_digest=$3,
        responded_at=issued_at+interval '1 minute' WHERE id=$1`,[id,status,status==="passed"?digest:hash(bytes)]);
    }
    async function member(id:string,days:number,renewal?:"failed"|"expired") {
      const node=randomUUID();
      profiles.set(id,node);
      await old.query("INSERT INTO nodes(id,auth_method,ed25519_public_key) VALUES ($1,'ed25519',$2)",[node,profileSigner().key]);
      await old.query("INSERT INTO node_backups(node_id,file_id) VALUES ($1,$2)",[node,file]);
      await proof(node,days,"passed");
      if (renewal) await proof(node,1,renewal);
    }
    await member(older,12);
    await member(yesterday,1);
    await member(privateId,1);
    await member(randomUUID(),31);
    await member(randomUUID(),15,"failed");
    await member(randomUUID(),15,"expired");
    for(let i=0;i<19;i++) await member(randomUUID(),3);
  });
  await pool.query("UPDATE models SET current_hf_commit_sha=repeat('a',40)");
  // The fixture owner supplies historical consent dates, never the public API.
  for(const [id,node] of profiles) if(id!==privateId) await pool.query(`INSERT INTO profile_settings(node_id,profile_id,visible_since)
    VALUES($1,$2,now()-interval '40 days')`,[node,id]);
  const read=async(id?:string)=>{
    const response=await activityRead(app,new Request("https://registry.example/api/activity"+(id?"?profile_id="+id:"")));
    assert.equal(response.status,200);
    return (await response.json()).events as {profile_id:string,verified_day:string}[];
  };
  const feed=await read();
  assert.equal(feed.length,20);
  assert.equal(feed[0]?.profile_id,yesterday);
  assert.ok(feed[0]!.verified_day>feed[1]!.verified_day);
  assert.ok(feed.every(e=>e.profile_id!==older && e.profile_id!==privateId));
  const isolated=await read(older);
  assert.equal(isolated.length,1);
  assert.equal(isolated[0]?.profile_id,older);
  assert.ok(isolated[0]!.verified_day<feed[19]!.verified_day);
  for(const id of [...profiles.keys()].slice(2,6)) assert.deepEqual(await read(id),[]);
});
