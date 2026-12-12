import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { assignmentWrite } from "../assignments";
import { nodeWrite } from "../api";
import { catalogRead } from "../catalog";
import { challengeWrite } from "../challenges";
import { profileWrite, activityRead } from "../profiles";
import { seedingWrite } from "../seeding";
import { modelSnapshots } from "../schema";
import { buildBank } from "./bank";
import { parseRevision, saveRevision } from "./huggingface";
import { testPostgres } from "./test-postgres";

const run = promisify(execFile);
const register = "/api/nodes/register";
const ask = "/api/challenges/request";
const submit = "/api/challenges/verify";

test("compiled client verifies a pinned tree through signed HTTP without uploading files", {timeout:300000}, async t => {
  const {stdout} = await run("cargo",["build","--locked","--bin","weight-index","--message-format=json"],
    {maxBuffer:16*1024*1024});
  const binary = stdout.trim().split("\n").map(line=>JSON.parse(line))
    .find(r=>r.target?.name==="weight-index" && r.executable)?.executable;
  assert.equal(typeof binary,"string");
  const {db,app,pool} = await testPostgres(t);
  const dir = await mkdtempDisposable(join(tmpdir(),"snapshot-cli-"));
  t.after(()=>dir.remove());
  const root = join(dir.path,"snapshot");
  const linked = join(dir.path,"linked");
  await mkdir(join(root,"part"),{recursive:true});
  await mkdir(linked);
  const weights = randomBytes(10240);
  const config = Buffer.from("synthetic");
  const empty = Buffer.alloc(0);
  await writeFile(join(root,"part","weights"),weights);
  for (const folder of [root,linked]) {
    await writeFile(join(folder,"config"),config);
    await writeFile(join(folder,"empty"),empty);
  }
  await symlink(join(root,"part"),join(linked,"part"),process.platform==="win32"?"junction":"dir");
  const repo = "test/cli";
  const blob = (data:Buffer) => createHash("sha1").update("blob "+data.length+"\0").update(data).digest("hex");
  const revision = parseRevision({repo,originCountry:"US"},{
    id:repo,sha:"a".repeat(40),cardData:{license:"mit"},siblings:[
      {rfilename:"config",size:config.length,blobId:blob(config)},
      {rfilename:"empty",size:0,blobId:blob(empty)},
      {rfilename:"part/weights",size:weights.length,blobId:"d".repeat(40),
        lfs:{size:weights.length,sha256:createHash("sha256").update(weights).digest("hex")}},
    ],
  });
  await saveRevision(db,revision);
  const [pin] = await db.select().from(modelSnapshots);
  assert.ok(pin);
  // A second current model forces the CLI to select the exact pin.
  await saveRevision(db,{...revision,model:{...revision.model,hfRepoId:"test/second"}});
  const plans:string[] = [];
  const writes:string[] = [];
  const errors:unknown[] = [];
  let mutateNext = false;
  let raceProfiles=false;
  let releaseBarrier!:()=>void;
  const barrier=new Promise<void>(resolve=>{ releaseBarrier=resolve; });
  let changes=0;
  let reports=0;
  const hash="f".repeat(64);
  const active=async()=>{
    const stats=await catalogRead(app,new Request("https://registry.example/api/stats"),"stats");
    return (await stats.json()).active_seeders;
  };
  let redirected = false;
  let redirectPost = false;
  let attack = "";
  let pages = 0;
  let requests = 0;
  const server = createServer((req,res)=>{
    void dispatch().catch(error=>{errors.push(error); res.writeHead(500).end();});
    async function dispatch() {
      requests++;
      if (redirected) {
        res.writeHead(307,{location:"/trap"}).end();
        return;
      }
      const url = new URL(req.url!,origin);
      const path = url.pathname;
      const chunks:Buffer[] = [];
      for await (const part of req) chunks.push(part);
      const payload = Buffer.concat(chunks);
      let response: Response;
      if (req.method==="GET") {
        assert.equal(req.headers.authorization,undefined);
        assert.equal(payload.length,0);
        assert.ok(path==="/api/models" || path==="/api/manifest");
        assert.equal(url.searchParams.get("snapshot_id"),pin!.id);
        response = await catalogRead(app,new Request(url),path==="/api/models"?"models":"manifest");
        // Corrupt the network response only after the real handler has run.
        if (attack) {
          const data = await response.json();
          if (path==="/api/models") {
            const summary = data.models[0].snapshots[0];
            if (attack==="empty") data.models=[];
            if (attack==="total") summary.total_bytes="1";
            if (attack==="count") summary.file_count++;
            if (attack==="cap") summary.file_count=101;
          } else {
            pages++;
            const first = data.files[0];
            if (attack==="pin") data.snapshot_id="99999999-9999-4999-8999-999999999999";
            if (attack==="repo") data.hf_repo_id="other/repo";
            if (attack==="traversal") first.path="../node.key";
            if (attack==="case") data.files[1].path=first.path.toUpperCase();
            if (attack==="cap") {
              first.file_id="00000000-0000-4000-8000-"+String(pages).padStart(12,"0");
              first.path="part"+pages;
              data.files=[first];
              data.next_cursor=first.file_id;
            }
            if (attack==="commit" || attack==="backward") {
              if (pages===1) {
                data.files=[first];
                data.next_cursor=first.file_id;
              } else if (attack==="commit") data.hf_commit_sha="c".repeat(40);
              else first.file_id=url.searchParams.get("cursor");
            }
          }
          response=Response.json(data);
        }
      } else {
        assert.equal(req.method,"POST");
        if (path==="/api/profile") {
          const body=JSON.parse(payload.toString());
          assert.deepEqual(Object.keys(body).sort(), "visible" in body ? ["revision","visible"] : []);
          const request=new Request(url,{method:"POST",body:payload,headers:{
            "content-type":req.headers["content-type"]!, authorization:req.headers.authorization!,
          }});
          if (raceProfiles && "visible" in body) {
            if (++changes===2) releaseBarrier();
            await barrier;
          }
          response=await profileWrite(app,origin,request);
          res.writeHead(response.status,{"content-type":"application/json"}).end(await response.text());
          return;
        }
        if (path==="/api/seeding/report" || path==="/api/seeding/stop") {
          const action=path.endsWith("report")?"report":"stop";
          assert.deepEqual(Object.keys(JSON.parse(payload.toString())).sort(),action==="report"?
            ["bt_v2_infohash","snapshot_id"]:["snapshot_id"]);
          const request=new Request(url,{method:"POST",body:payload,headers:{
            "content-type":req.headers["content-type"]!, authorization:req.headers.authorization!,
          }});
          const replay=request.clone();
          response=await seedingWrite(app,origin,request,action);
          const repeated=await seedingWrite(app,origin,replay,action);
          assert.equal((await repeated.json()).error,"replayed");
          const text=await response.text();
          assert.doesNotMatch(text,/magnet|infohash|node_id|nonce|ffffffffff/);
          assert.equal(response.headers.get("cache-control"),"private, no-store");
          reports++;
          res.writeHead(response.status,{"content-type":"application/json"}).end(text);
          return;
        }
        if (path.startsWith("/api/assignments/")) {
          const action=path.slice("/api/assignments/".length);
          assert.ok(action==="recommend" || action==="reserve" || action==="release");
          assert.deepEqual(Object.keys(JSON.parse(payload.toString())),action==="recommend"?[]:
            [action==="reserve"?"snapshot_id":"reservation_id"]);
          plans.push(action);
          const request=new Request(url,{method:"POST",body:payload,headers:{
            "content-type":req.headers["content-type"]!, authorization:req.headers.authorization!,
          }});
          response=await assignmentWrite(app,origin,request,action);
          res.writeHead(response.status,{"content-type":"application/json"}).end(await response.text());
          return;
        }
        assert.ok(path===register || path===ask || path===submit);
        assert.ok(payload.length<=256);
        const parsed = JSON.parse(payload.toString());
        assert.deepEqual(Object.keys(parsed).sort(),path===register?["capacity_bytes"]:path===ask?["file_id"]:["challenge_id","digest"]);
        if (path===submit) assert.match(parsed.digest,/^[a-f0-9]{64}$/);
        if (path===ask && redirectPost) {
          assert.match(req.headers.authorization ?? "",/^Ed25519 /);
          res.writeHead(307,{location:"/trap"}).end();
          return;
        }
        if (path===ask && mutateNext) {
          mutateNext=false;
          const other = (await pool.query("SELECT path FROM model_files WHERE snapshot_id=$1 AND id<>$2 AND size_bytes>0",
            [pin!.id,parsed.file_id])).rows[0].path;
          const data = Buffer.from(other==="config" ? config : weights);
          data[0]=data[0]!^1;
          await writeFile(join(root,other),data);
        }
        writes.push(path);
        const request = new Request(url,{method:"POST",body:payload,headers:{
          "content-type":req.headers["content-type"]!,authorization:req.headers.authorization!,
        }});
        response = path===register ? await nodeWrite(app,origin,request,path) : await challengeWrite(app,origin,request,path);
      }
      res.writeHead(response.status,{"content-type":"application/json"}).end(await response.text());
    }
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>{server.close();});
  const address = server.address();
  assert.ok(address && typeof address!=="string");
  const origin = "http://127.0.0.1:"+address.port;
  let key = "node.key";
  const cli = (...args:string[])=>run(binary,["--key",join(dir.path,key),...args],{cwd:dir.path,timeout:20000});
  const verify = (folder:string,...extra:string[])=>cli("verify","--registry",origin,"--snapshot",pin.id,"--root",folder,...extra);
  await cli("init");
  await cli("register","--registry",origin,"--bytes","15000");
  await assert.rejects(verify(root,"--cycles","0"),/invalid value/);
  await assert.rejects(verify(root,"--interval-hours","0"),/invalid value/);
  for (const bad of ["1","191","625"]) await assert.rejects(verify(root,"--interval-hours",bad),/invalid value/);
  await assert.rejects(verify(root),/missing a trusted SHA-256/);
  await buildBank(db,pin.id,root,3);
  await assert.rejects(verify(linked),/Unsafe, missing, changed or corrupt/);
  const corrupted = Buffer.from(weights);
  corrupted[0]=corrupted[0]!^1;
  await writeFile(join(root,"part","weights"),corrupted);
  await assert.rejects(verify(root),/corrupt/);
  await writeFile(join(root,"part","weights"),weights);
  redirected=true;
  const before=requests;
  await assert.rejects(verify(root),/Registry refused/);
  assert.equal(requests,before+1);
  redirected=false;
  for (const mode of ["empty","pin","repo","commit","backward","case","traversal","count","total","cap"]) {
    attack=mode;
    pages=0;
    await assert.rejects(verify(root), mode==="empty"?/no longer current/:
      mode==="case" || mode==="traversal"?/Unsafe or duplicate/:/Invalid or incomplete/);
    if (mode==="cap") assert.equal(pages,100);
    if (mode==="commit" || mode==="backward") assert.equal(pages,2);
  }
  attack="";
  redirectPost=true;
  const start=requests;
  await assert.rejects(verify(root),/Registry refused/);
  assert.equal(requests,start+3);
  redirectPost=false;
  assert.deepEqual(writes,[register]);
  assert.equal((await pool.query("SELECT FROM verification_challenges WHERE status='banked'")).rowCount,6);
  assert.deepEqual(plans,[]);
  const recommend=()=>cli("recommend","--registry",origin);
  const reserve=()=>cli("reserve","--registry",origin,"--snapshot",pin.id);
  assert.ok((await recommend()).stdout.includes(pin.id));
  await assert.rejects(cli("reserve","--registry",origin,"--snapshot","../key"),/snapshot UUID/);
  const ticket=(await reserve()).stdout.match(/^Reservation ([a-f0-9-]{36}) /)?.[1];
  assert.ok(ticket);
  assert.ok((await recommend()).stdout.includes(ticket));
  await assert.rejects(reserve(),/already planned/);
  const release=()=>cli("release","--registry",origin,"--reservation",ticket);
  assert.ok((await release()).stdout.includes(ticket));
  await assert.rejects(release(),/no longer available/);
  await reserve();
  assert.deepEqual(plans,["recommend","reserve","recommend","reserve","release","release","reserve"]);
  assert.equal(reports,0);
  await pool.query("UPDATE models SET bt_v2_infohash=$1 WHERE hf_repo_id=$2",[hash,repo]);
  const report=(value=hash)=>cli("report-seeding","--registry",origin,"--snapshot",pin.id,"--infohash",value);
  const stop=()=>cli("stop-seeding","--registry",origin,"--snapshot",pin.id);
  await assert.rejects(report(),/verified coverage/);
  assert.equal(await active(),0);
  const profile=async(action:string)=>(await cli("profile",action,"--registry",origin)).stdout;
  const feed=async()=> (await (await activityRead(app,new Request(origin+"/api/activity"))).json()).events;
  assert.match(await profile("status"),/^Private/);
  assert.deepEqual(await feed(),[]);
  raceProfiles=true;
  const race=await Promise.allSettled([profile("hide"),profile("hide")]);
  raceProfiles=false;
  assert.equal(changes,2);
  assert.equal(race.filter(r=>r.status==="fulfilled").length,1);
  const conflict=race.find(r=>r.status==="rejected");
  assert.match(conflict?.reason.stderr,/Profile changed or request replayed/);
  const id=(await profile("publish")).match(/^Public profile ([0-9a-f-]{36})\./)?.[1];
  assert.ok(id);
  assert.deepEqual(await feed(),[]);
  const result=await verify(root);
  const events=await feed();
  assert.equal(events.length,1);
  assert.match(events[0].verified_day,/^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(events,[{profile_id:id,hf_repo_id:repo,verified_day:events[0].verified_day}]);
  assert.match(await profile("hide"),/^Private/);
  assert.deepEqual(await feed(),[]);
  const rotated=await profile("publish");
  assert.match(rotated,/^Public profile/);
  assert.ok(!rotated.includes(id));
  assert.deepEqual(await feed(),[]);
  assert.match(await profile("hide"),/^Private/);
  assert.match(result.stdout,/Checked 3 local files/);
  assert.match(result.stdout,/2 range proofs accepted/);
  assert.match((await recommend()).stdout,/^No new snapshots/);
  assert.deepEqual(writes,[register,ask,submit,ask,submit]);
  assert.deepEqual(errors,[]);
  assert.equal((await pool.query("SELECT FROM verification_challenges WHERE status='passed'")).rowCount,2);
  assert.equal((await pool.query("SELECT verified_backup_count FROM verified_backup_counts WHERE snapshot_id=$1",[pin.id])).rows[0].verified_backup_count,"1");
  await assert.rejects(verify(root),/Request limit reached/);
  await assert.rejects(report(hash+"&tr=bad"),/64-character/);
  await assert.rejects(report("b".repeat(64)),/current swarm/);
  assert.equal(await active(),0);
  assert.match((await report()).stdout,/Report expires/);
  await report();
  assert.equal(await active(),1);
  assert.equal((await pool.query("SELECT FROM seeding_leases")).rowCount,1);
  assert.equal((await pool.query("SELECT FROM node_backups WHERE is_seeding")).rowCount,2);
  assert.match((await stop()).stdout,/withdrawn/);
  assert.equal(await active(),0);
  await report();
  await pool.query("UPDATE seeding_leases SET reported_at=now()-interval '2 hours',expires_at=now()-interval '1 hour'");
  assert.equal(await active(),0);
  await report();
  assert.equal(await active(),1);
  await pool.query("UPDATE models SET bt_v2_infohash=repeat('a',64) WHERE hf_repo_id=$1",[repo]);
  assert.equal(await active(),0);
  assert.equal((await pool.query("SELECT FROM seeding_leases")).rowCount,0);
  await assert.rejects(report(),/current swarm/);
  await report("a".repeat(64));
  assert.equal(await active(),1);
  await pool.query("UPDATE models SET redistribution_allowed=false WHERE hf_repo_id=$1",[repo]);
  assert.equal(await active(),0);
  await assert.rejects(report("a".repeat(64)),/current swarm/);
  assert.equal((await pool.query("SELECT FROM node_backups WHERE is_seeding")).rowCount,0);
  assert.equal((await pool.query("SELECT FROM verification_challenges WHERE status='passed'")).rowCount,2);
  // Change a different file after preflight but before its challenge.
  key = "other.key";
  await cli("init");
  await cli("register","--registry",origin,"--bytes","15000");
  mutateNext=true;
  const writeCount=writes.length;
  await assert.rejects(verify(root),/changed or corrupt/);
  assert.deepEqual(writes.slice(writeCount),[ask,submit]);
  assert.equal((await pool.query("SELECT verified_backup_count FROM verified_backup_counts WHERE snapshot_id=$1",[pin.id])).rows[0].verified_backup_count,"1");
  assert.deepEqual(errors,[]);
});
