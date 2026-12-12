import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import vector from "../../../fixtures/bep52.json";
import { buildBank } from "./bank";
import { parseRevision, saveRevision } from "./huggingface";
import { restoreDrill } from "./rehearsal-restore";
import { profileSigner } from "./profile-fixture";
import { measurePlans, proofHistory } from "./rehearsal-history";
import { publishSwarm, revokeSwarm } from "./swarm";
import { testPool, testPostgres } from "./test-postgres";

const run=promisify(execFile);
const repo="fixture/boundary";
const marker="synthetic-private-marker";
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");

async function runtimeRoles(url:string,owner:Pool) {
  const offline=new URL(url);
  assert.equal(offline.hostname,"127.0.0.1");
  const secret=randomBytes(32).toString("hex");
  await owner.query(`CREATE ROLE test_offline LOGIN NOSUPERUSER NOINHERIT PASSWORD '${secret}' IN ROLE weight_index_verifier`);
  offline.username="test_offline";
  offline.password=secret;
  offline.searchParams.set("options","-c role=weight_index_verifier");
  const verifier=testPool({connectionString:offline.href,max:1});
  const web=testPool({connectionString:url,max:1});
  try {
    for(const [pool,role,other] of [[web,"weight_index_app","weight_index_verifier"],
      [verifier,"weight_index_verifier","weight_index_app"]] as const) {
      const {rows:[identity]}=await pool.query(`SELECT current_user AS role,
        has_schema_privilege(current_user,'public','CREATE') AS ddl,
        has_table_privilege(current_user,'verification_challenges','SELECT,UPDATE,DELETE,TRUNCATE') AS change,
        pg_has_role(session_user,$1,'MEMBER') AS crossover,
        (SELECT rolsuper OR rolcreaterole OR rolbypassrls FROM pg_roles WHERE rolname=session_user) AS privileged`,[other]);
      assert.deepEqual(identity,{role,ddl:false,change:false,crossover:false,privileged:false});
      await assert.rejects(pool.query("SET ROLE postgres"),{code:"42501"});
      await assert.rejects(pool.query("SELECT expected_digest FROM verification_challenges"),{code:"42501"});
    }
    await assert.rejects(web.query("SELECT * FROM publishable_snapshots"),{code:"42501"});
    await assert.rejects(verifier.query("SELECT * FROM nodes"),{code:"42501"});
    return {verifier,secret};
  } catch(error) {
    await verifier.shutdown();
    throw error;
  } finally { await web.shutdown(); }
}

test("production bundle, compiled CLI, offline verifier and 100k-proof upgrade", {timeout:300000},async t=>{
  const {stdout}=await run("cargo",["build","--locked","--bin","weight-index","--message-format=json"],
    {maxBuffer:16*1024*1024});
  const binary=stdout.trim().split("\n").map(line=>JSON.parse(line))
    .find(r=>r.target?.name==="weight-index" && r.executable)?.executable;
  assert.equal(typeof binary,"string");
  const source=await testPostgres(t,proofHistory);
  const {db,pool,appUrl}=source;
  await pool.query(`UPDATE models SET current_hf_commit_sha=repeat('a',40);
    UPDATE nodes SET capacity_bytes=50000000;
    INSERT INTO profile_settings(node_id,profile_id,visible_since)
      SELECT node_id,gen_random_uuid(),now()-interval '80 days' FROM complete_nodes LIMIT 30`);
  const dir=await mkdtempDisposable(join(tmpdir(),"registry-rehearsal-"));
  t.after(()=>dir.remove());
  const root=join(dir.path,"boundary"),meta=join(dir.path,"offline.torrent");
  await mkdir(root);
  const siblings=[];
  let total=0;
  for(const [rfilename,[size,byte]] of Object.entries(vector.files)) {
    assert.ok(size && byte);
    const data=Buffer.alloc(size,byte);
    total+=size;
    await writeFile(join(root,rfilename),data);
    siblings.push({rfilename,size,blobId:createHash("sha1").update("blob "+size+"\0").update(data).digest("hex"),
      lfs:{size,sha256:sha(data)}});
  }
  await writeFile(meta,Buffer.from(vector.metadata,"base64"));
  const entry={repo,originCountry:"US"};
  const card={id:repo,sha:"b".repeat(40),cardData:{license:"mit"},siblings};
  const ingest=(gated:boolean)=>saveRevision(db,parseRevision(entry,{...card,gated}));
  assert.equal(await ingest(false),"sealed");
  const {rows:[{id}]}=await pool.query(`SELECT s.id FROM model_snapshots s JOIN models m ON s.model_id=m.id
    WHERE m.hf_repo_id=$1`,[repo]);
  const {verifier,secret}=await runtimeRoles(appUrl,pool);
  const trusted=drizzle(verifier);
  const publish=()=>publishSwarm(trusted,id,root,meta);
  const server=fork("test-server.mjs",[],{cwd:resolve("../../apps/web"),execArgv:[],silent:true,
    env:{NODE_ENV:"production",NEXT_TELEMETRY_DISABLED:"1",DATABASE_URL:appUrl,
      SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TEMP:process.env.TEMP,TMP:process.env.TMP}});
  const forbidden=[marker,dir.path,vector.infohash,"127.0.0.1","postgres://","expected_digest",
    new URL(appUrl).password,secret];
  let logs="";
  for(const stream of [server.stdout!,server.stderr!]) stream.on("data",chunk=>{logs+=chunk.toString();});
  try {
    const ready=new AbortController();
    const signal=AbortSignal.any([ready.signal,AbortSignal.timeout(30000)]);
    const [port]=await Promise.race([once(server,"message",{signal}),once(server,"exit",{signal}).then(()=>{
      throw new Error("Loopback server failed");
    })]).finally(()=>ready.abort());
    assert.ok(Number.isInteger(port) && port>0);
    const origin="http://127.0.0.1:"+port;
    const cli=async(...args:string[])=>(await run(binary,["--key",join(dir.path,"private.key"),...args],
      {cwd:dir.path,timeout:30000})).stdout;
    const command=(name:string,...args:string[])=>cli(name,"--registry",origin,...args);
    const request=(path:string)=>fetch(origin+"/api/"+path,{redirect:"error",signal:AbortSignal.timeout(10000)});
    async function get(path:string) {
      const response=await request(path);
      assert.equal(response.status,200);
      assert.match(response.headers.get("cache-control")??"",/no-store/);
      const body=await response.text();
      assert.doesNotMatch(body,/expected_digest|challenge_id|node_id|nonce|ed25519|response_digest|private.key/);
      return JSON.parse(body);
    }
    const snap=async()=>(await get("models?snapshot_id="+id)).models[0].snapshots[0];
    const verify=()=>command("verify","--snapshot",id,"--root",root);
    const registration=await cli("init");
    const key=registration.match(/Public key ([a-f0-9]{64})/)?.[1];
    assert.ok(key);
    forbidden.push(key);
    await command("register","--bytes",String(total));
    assert.match(await command("recommend"),/No new snapshots/);
    await assert.rejects(verify(),/Challenge unavailable/);
    assert.equal((await snap()).verified_backup_count,0);
    assert.deepEqual(await buildBank(trusted,id,root,3),{files:5,challenges:15});
    t.diagnostic(JSON.stringify(await measurePlans(pool)));
    await publish();
    assert.equal((await snap()).magnet,"magnet:?xt=urn:btmh:1220"+vector.infohash);
    assert.equal((await snap()).magnet_uri,(await snap()).magnet);
    assert.ok((await command("recommend")).includes(id));
    assert.match(await command("reserve","--snapshot",id),/^Reservation /);
    assert.equal((await get("stats")).verified_bytes,"8000");
    await command("profile","publish");
    const file=join(root,"small.bin");
    await writeFile(file,Buffer.alloc(32771,255));
    await assert.rejects(verify(),/corrupt/);
    assert.equal((await pool.query("SELECT FROM verification_challenges WHERE status='banked'")).rowCount,15);
    // A second key bypasses the CLI's local checksum gate. Send a real
    // signature and a digest computed from the corrupt bytes to the server.
    const challenger=profileSigner();
    async function post(target:string,input:object,expected:number) {
      const signed=challenger.signed(origin,input,undefined,target);
      const response=await fetch(origin+target,{method:"POST",headers:signed.headers,
        body:await signed.text(),redirect:"error",signal:AbortSignal.timeout(10000)});
      assert.equal(response.status,expected);
      return response.json();
    }
    await post("/api/nodes/register",{capacity_bytes:total},201);
    const {rows:[small]}=await pool.query("SELECT id FROM model_files WHERE snapshot_id=$1 AND path='small.bin'",[id]);
    const draw=await post("/api/challenges/request",{file_id:small.id},200);
    assert.equal(draw.file_id,small.id);
    const digest=sha(Buffer.concat([Buffer.from(draw.nonce,"hex"),Buffer.alloc(draw.length,255)]));
    forbidden.push(challenger.key,draw.nonce,digest);
    const answer={challenge_id:draw.challenge_id,digest};
    assert.deepEqual(await post("/api/challenges/verify",answer,200),
      {challenge_id:draw.challenge_id,result:"failed",backup_verified:false});
    assert.equal((await post("/api/challenges/verify",answer,409)).error,"already_answered");
    assert.equal((await pool.query(`SELECT FROM verification_challenges WHERE id=$1 AND status='failed'
      AND response_digest=$2 AND expected_digest<>$2`,[draw.challenge_id,digest])).rowCount,1);
    assert.equal((await snap()).verified_backup_count,0);
    await writeFile(file,Buffer.alloc(32771,1));
    assert.match(await verify(),/5 range proofs accepted/);
    const stats=await get("stats");
    assert.deepEqual([stats.verified_bytes,stats.verified_backups,stats.models_preserved,stats.models_at_risk],
      [String(8000+total),801,2,1]);
    assert.equal((await snap()).verified_backup_count,1);
    await command("report-seeding","--snapshot",id,"--infohash",vector.infohash);
    assert.equal((await get("stats")).active_seeders,1);
    await revokeSwarm(trusted,id);
    assert.equal((await snap()).magnet,undefined);
    assert.equal((await get("stats")).active_seeders,0);
    await publish();
    await ingest(true);
    assert.doesNotMatch(JSON.stringify(await snap()),/magnet|infohash|active_seeders/);
    await assert.rejects(publish(),/Ineligible snapshot/);
    await ingest(false);
    assert.equal((await snap()).magnet,undefined);
    await publish();
    assert.equal((await snap()).bt_v2_infohash,vector.infohash);
    assert.equal((await snap()).active_seeders,0);

    const times:number[]=[];
    for(let batch=0;batch<5;batch++) {
      await Promise.all(["stats","models","activity","stats","activity","models"].map(async path=>{
        const start=performance.now();
        const data=await get(path);
        times.push(performance.now()-start);
        if(path==="stats") assert.equal(data.verified_backups,801);
        if(path==="activity") assert.equal(data.events.length,20);
        if(path==="models") assert.equal(data.models.length,2);
      }));
    }
    times.sort((a,b)=>a-b);
    assert.equal(times.length,30);
    t.diagnostic("30 loopback reads, concurrency 6, median "+Math.round(times[14]!)+"ms, p95 "+Math.round(times[28]!)+"ms");
    // Hold activity's only connection and verify bounded rejection plus independent reads/writes.
    const lock=await pool.connect();
    try {
      await lock.query("BEGIN");
      await lock.query("LOCK TABLE profile_settings IN ACCESS EXCLUSIVE MODE");
      const requests=Promise.all([request("activity"),request("activity")]);
      const [catalog,write]=await Promise.all([get("stats"),command("capacity","--bytes",String(total))]);
      assert.equal(catalog.verified_backups,801);
      assert.match(write,/Storage budget saved/);
      const denied=await requests;
      for (const response of denied) {
        assert.equal(response.status,503);
        assert.deepEqual(await response.json(),{error:"service_unavailable",message:"service unavailable"});
      }
    } finally { await lock.query("ROLLBACK"); lock.release(); }
    assert.equal((await get("activity")).events.length,20);
    const bad=await fetch(origin+"/api/profile",{method:"POST",headers:{"content-type":"application/json",
      "user-agent":marker,authorization:marker},body:"{}"});
    assert.equal(bad.status,401);
    assert.equal((await request("download")).status,404);
    assert.match(logs,/Activity read failed/);
    await restoreDrill(source,join(dir.path,"restored"),key,total,
      {key:challenger.key,id:draw.challenge_id},()=>revokeSwarm(trusted,id));
    t.diagnostic("Recovered the named WAL target with both revocations and no later write");
  } finally {
    let stuck=false;
    const timer=setTimeout(()=>{ stuck=true; server.kill("SIGKILL"); },5000);
    try {
      if(server.connected) server.disconnect();
      if(server.exitCode===null && server.signalCode===null) await once(server,"exit");
    } finally {
      clearTimeout(timer);
      await verifier.shutdown();
    }
    assert.equal(stuck,false,"Loopback server failed to stop");
    for (const value of forbidden)
      assert.ok(!logs.includes(value),"Sensitive data in application logs");
  }
});
