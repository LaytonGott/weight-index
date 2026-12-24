import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdir,mkdtempDisposable,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import vector from "../../../fixtures/bep52.json";
import {test} from "node:test";
import {sql} from "drizzle-orm";
import {drizzle} from "drizzle-orm/node-postgres";
import {catalogRead} from "../catalog";
import {modelSnapshots} from "../schema";
import {buildBank} from "./bank";
import {parseRevision,saveRevision} from "./huggingface";
import {publishSwarm,revokeSwarm} from "./swarm";
import {testPostgres} from "./test-postgres";

const sha=(bytes:Buffer)=>createHash("sha256").update(bytes).digest();

// Independent whole-tree construction. 129 leaves, a short final block,
// 127 zero hashes and three transmitted piece hashes, including the partial piece.
function reference(data:Buffer) {
  let level:Buffer[]=Array.from({length:256},(_,i)=>
    i<129 ? sha(data.subarray(i*16384,(i+1)*16384)) : Buffer.alloc(32));
  let layer=Buffer.alloc(0);
  while (level.length>1) {
    if (level.length===4) layer=Buffer.concat(level.slice(0,3));
    level=Array.from({length:level.length/2},(_,i)=>sha(Buffer.concat([level[2*i]!,level[2*i+1]!])));
  }
  const root=level[0]!;
  const info=Buffer.concat([
    Buffer.from("d9:file treed3:dird4:partd0:d6:lengthi"+data.length+"e11:pieces root32:"),
    root,Buffer.from("eee5:emptyd0:d6:lengthi0eee5:smalld0:d6:lengthi1e11:pieces root32:"),
    sha(Buffer.from("x")),Buffer.from("eee12:meta versioni2e4:name4:demo12:piece lengthi1048576ee"),
  ]);
  const metadata=Buffer.concat([Buffer.from("d4:info"),info,Buffer.from("12:piece layersd32:"),root,Buffer.from("96:"),layer,Buffer.from("ee")]);
  return {metadata,hash:sha(info).toString("hex")};
}

test("offline publication requires exact canonical BEP 52 metadata, originals and live license",async t=>{
  const {db,pool,app}=await testPostgres(t);
  const dir=await mkdtempDisposable(join(tmpdir(),"metainfo-"));
  t.after(()=>dir.remove());
  const root=join(dir.path,"tree"),path=join(dir.path,"external.torrent");
  await mkdir(join(root,"dir"),{recursive:true});
  const bytes=Buffer.alloc(2*1048576+17);
  for (let i=0;i<bytes.length;i++) bytes[i]=i%251;
  const {metadata,hash}=reference(bytes);
  const siblings=[];
  for (const [rfilename,data] of [["dir/part",bytes],["empty",Buffer.alloc(0)],["small",Buffer.from("x")]] as const) {
    await writeFile(join(root,rfilename),data);
    const blobId=createHash("sha1").update("blob "+data.length+"\0").update(data).digest("hex");
    siblings.push({rfilename,size:data.length,blobId,lfs:data===bytes?{size:data.length,sha256:sha(data).toString("hex")}:null});
  }
  const entry={repo:"org/demo",originCountry:"US"};
  const card={id:entry.repo,sha:"a".repeat(40),cardData:{license:"mit"},siblings};
  await saveRevision(db,parseRevision(entry,card));
  const [pin]=await db.select().from(modelSnapshots);
  assert.ok(pin);
  const read=async()=> (await (await catalogRead(app,new Request("https://registry.example/api/models"),"models")).json()).models[0].snapshots[0];
  const client=await pool.connect();
  try {
  await client.query("SET ROLE weight_index_verifier");
  assert.equal((await client.query("SELECT has_function_privilege(current_user,'public.seeding_report(text,uuid,text)','EXECUTE') AS can_report")).rows[0].can_report,false);
  assert.deepEqual((await app.execute(sql`SELECT has_table_privilege(current_user,'seeding_leases','SELECT,INSERT,UPDATE,DELETE') AS leases,
    has_table_privilege(current_user,'publishable_snapshots','SELECT') AS private_view,
    has_function_privilege(current_user,'public.invalidate_reports()','EXECUTE') AS revoke`)).rows,
    [{leases:false,private_view:false,revoke:false}]);
  const trusted=drizzle(client);
  const publish=()=>publishSwarm(trusted,pin.id,root,path);
  await writeFile(path,metadata);
  await assert.rejects(publish(),/Unsupported manifest/);
  await buildBank(trusted,pin.id,root,2);
  const altered=Buffer.from(metadata);
  altered[altered.length-3]=altered[altered.length-3]!^1;
  const extra=Buffer.from(metadata.toString("latin1").replace("5:small","5:extrad0:d6:lengthi0eee5:small"),"latin1");
  for (const rejected of [altered,extra,metadata.subarray(0,-1),
    Buffer.concat([Buffer.from("d8:announce1:x"),metadata.subarray(1)]),
    Buffer.concat([metadata.subarray(0,-1),Buffer.from("8:url-list1:xe")])]) {
    await writeFile(path,rejected);
    await assert.rejects(publish(),/Unexpected metainfo/);
    assert.equal((await read()).magnet,undefined);
  }
  await writeFile(path,metadata);
  await writeFile(join(root,"small"),"y");
  await assert.rejects(publish(),/does not match/);
  await writeFile(join(root,"small"),"x");
  assert.equal((await app.execute(sql`SELECT has_function_privilege(current_user,'public.publish_swarm(uuid,text)','EXECUTE') AS allowed`)).rows[0]?.allowed,false);
  await publish();
  assert.equal((await read()).magnet,"magnet:?xt=urn:btmh:1220"+hash);
  assert.equal((await client.query("SELECT publish_swarm($1,repeat('e',64)) AS done",[pin.id])).rows[0].done,false);
  assert.equal((await read()).bt_v2_infohash,hash);
  await revokeSwarm(trusted,pin.id);
  assert.equal((await read()).magnet,undefined);
  await publish();
  await saveRevision(db,parseRevision(entry,{...card,gated:"manual"}));
  await assert.rejects(publish(),/Ineligible snapshot/);
  assert.equal((await read()).bt_v2_infohash,undefined);
  await saveRevision(db,parseRevision(entry,{...card,sha:"b".repeat(40)}));
  await assert.rejects(publish(),/Ineligible snapshot/);
  // Even with permission forced on, a license name without its reviewed text cannot be published.
  const claimed={...card,id:"org/claimed",cardData:{license:"other",license_name:"kimi-k3"},
    siblings:[...siblings,{rfilename:"LICENSE",size:1,blobId:"9".repeat(40)}]};
  await saveRevision(db,parseRevision({...entry,repo:claimed.id},claimed));
  const {rows:[named]}=await pool.query("SELECT s.id FROM model_snapshots s JOIN models m ON m.id=s.model_id WHERE m.hf_repo_id=$1",[claimed.id]);
  await assert.rejects(publishSwarm(trusted,named.id,root,path),/Ineligible snapshot/);
  await pool.query("UPDATE models SET redistribution_allowed=true WHERE hf_repo_id=$1",[claimed.id]);
  await assert.rejects(publishSwarm(trusted,named.id,root,path),/Unreviewed license/);
  } finally { client.release(true); }
});

test("canonical metadata matches libtorrent for boundary sizes and duplicate piece layers",async t=>{
  const {db,app}=await testPostgres(t);
  const dir=await mkdtempDisposable(join(tmpdir(),"boundary-"));
  t.after(()=>dir.remove());
  const root=join(dir.path,"boundary"),path=join(dir.path,"boundary.torrent");
  await mkdir(root);
  const siblings=[];
  for (const [rfilename,[size,byte]] of Object.entries(vector.files)) {
    assert.ok(size && byte);
    const data=Buffer.alloc(size,byte);
    await writeFile(join(root,rfilename),data);
    siblings.push({rfilename,size,blobId:"b".repeat(40),lfs:{size,sha256:sha(data).toString("hex")}});
  }
  assert.equal(siblings.length,5);
  const repo="org/boundary";
  await saveRevision(db,parseRevision({repo,originCountry:"US"},{
    id:repo,sha:"a".repeat(40),cardData:{license:"mit"},siblings,
  }));
  const [pin]=await db.select().from(modelSnapshots);
  assert.ok(pin);
  await writeFile(path,Buffer.from(vector.metadata,"base64"));
  await publishSwarm(db,pin.id,root,path);
  const page=await catalogRead(app,new Request("https://registry.example/api/models"),"models");
  assert.equal((await page.json()).models[0].snapshots[0].bt_v2_infohash,vector.infohash);
});
