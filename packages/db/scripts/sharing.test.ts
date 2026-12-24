import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdir,mkdtempDisposable,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {test} from "node:test";
import {drizzle} from "drizzle-orm/node-postgres";
import plain from "../../../fixtures/hybrid.json";
import openface from "../../../fixtures/openface.json";
import {catalogRead} from "../catalog";
import {modelSnapshots} from "../schema";
import {count,countUrl,readCount,sharingRead} from "../sharing";
import {parseRevision,saveRevision} from "./huggingface";
import {publishChecked,publishShared,remoteJob,revokeSwarm} from "./swarm";
import {testPostgres} from "./test-postgres";
import {dict,hybridInfo,str} from "./torrent";

const bytes=(size:number,seed:number)=>Buffer.from(Array.from({length:size},(_,i)=>(i+seed)%251));
const key=(name:string)=>Buffer.from(name);
const trackers=["udp://tracker.example.org:6969/announce","http://tracker.example.org:6969/announce"];
const announce=(urls:string[])=>Buffer.concat([key("l"),...urls.map(u=>Buffer.concat([key("l"),str(key(u)),key("e")])),key("e")]);
type Vector=typeof plain&{commit?:string};
const layouts=[{vector:plain as Vector,name:"org__demo",layout:null},
  {vector:openface as Vector,name:"org--demo@0123456789ab",layout:"openface"}];
const contentsOf=(vector:Vector)=>new Map(vector.files.map((f,i)=>[f.path,bytes(f.size,i)]));
const build=(vector:Vector)=>hybridInfo(vector.repo,vector.piece_length,vector.files,async(path,consume)=>{
  // Uneven chunks must not change the result.
  const data=contentsOf(vector).get(path)!;
  for (let i=0;i<data.length;i+=70001) consume(data.subarray(i,i+70001));
},vector.commit);

for (const {vector,name} of layouts) test("the shared layout matches the independent vector: "+name,async()=>{
  const info=await build(vector);
  assert.ok(info.includes(name.length+":"+name));
  assert.equal(info.length,vector.info_length);
  assert.equal(createHash("sha1").update(info).digest("hex"),vector.bt_v1_infohash);
  assert.equal(createHash("sha256").update(info).digest("hex"),vector.bt_v2_infohash);
});

for (const {vector,name,layout} of layouts) test("a torrent made by others is listed only when local originals rebuild it exactly: "+name,async t=>{
  const contents=contentsOf(vector);
  const {db,pool,app}=await testPostgres(t);
  const dir=await mkdtempDisposable(join(tmpdir(),"shared-"));
  t.after(()=>dir.remove());
  const root=join(dir.path,"tree"),path=join(dir.path,"theirs.torrent");
  const siblings=[];
  for (const {path:rfilename,size,sha256} of vector.files) {
    await mkdir(dirname(join(root,rfilename)),{recursive:true});
    await writeFile(join(root,rfilename),contents.get(rfilename)!);
    siblings.push({rfilename,size,blobId:"b".repeat(40),lfs:{size,sha256}});
  }
  const entry={repo:vector.repo,originCountry:"US"};
  const card={id:entry.repo,sha:vector.commit??"a".repeat(40),cardData:{license:"mit"},siblings};
  await saveRevision(db,parseRevision(entry,card));
  const [pin]=await db.select().from(modelSnapshots);
  assert.ok(pin);
  const info=await build(vector);
  const torrent=(body:Buffer,urls=trackers)=>dict([
    [key("announce-list"),announce(urls)],[key("comment"),str(key("ignored"))],[key("info"),body],
    [key("url-list"),announce(["https://elsewhere.example/files/"])],
  ]);
  const read=async()=>(await (await catalogRead(app,new Request("https://registry.example/api/models"),"models")).json()).models[0].snapshots[0];
  const ask=(id=pin.id,extra="",counts:(tracker:string,hash:string)=>Promise<number|null>=async()=>7)=>
    sharingRead(app,new Request("https://registry.example/api/sharing?snapshot_id="+id+extra),counts);
  const client=await pool.connect();
  try {
    await client.query("SET ROLE weight_index_verifier");
    const trusted=drizzle(client);
    const publish=()=>publishShared(trusted,pin.id,root,path);
    const text=info.toString("latin1");
    for (const [body,problem] of [
      // A renamed file, another torrent name, extra keys and a flipped hash are all different content.
      [Buffer.from(text.replaceAll("5:small","5:smaIl"),"latin1"),/Unexpected metainfo/],
      [Buffer.from(text.replace(name,name.slice(0,-1)+"0"),"latin1"),/Unexpected metainfo/],
      // Naming the other convention does not help either.
      [Buffer.from(text.replace(name.length+":"+name,layout ? "9:org__demo" : "22:org--demo@aaaaaaaaaaaa"),"latin1"),/Unexpected metainfo/],
      [Buffer.from(text.slice(0,-1)+"7:privatei1ee","latin1"),/Unexpected metainfo/],
      [Buffer.concat([info.subarray(0,-2),Buffer.from([info.at(-2)!^1]),info.subarray(-1)]),/Unexpected metainfo/],
      [info.subarray(0,-1),/Invalid metainfo/],
    ] as const) {
      await writeFile(path,torrent(body));
      await assert.rejects(publish(),problem);
      assert.equal((await read()).swarm,undefined);
    }
    assert.equal((await ask()).status,404);
    // Only plain public tracker names survive. Addresses, private paths and queries do not.
    await writeFile(path,torrent(info,["http://127.0.0.1/announce","http://10.0.0.1:80/announce","https://t.example.org/announce?key=1",
      "http://localhost/announce","wss://t.example.org/announce",...trackers]));
    await writeFile(join(root,"small"),"y");
    await assert.rejects(publish(),/does not match/);
    await writeFile(join(root,"small"),contents.get("small")!);
    await publish();
    const magnet="magnet:?xt=urn:btih:"+vector.bt_v1_infohash+"&xt=urn:btmh:1220"+vector.bt_v2_infohash+"&dn="+name+
      trackers.map(u=>"&tr="+encodeURIComponent(u)).join("");
    const shown=await read();
    assert.deepEqual(shown.swarm,{bt_v1_infohash:vector.bt_v1_infohash,name,piece_length:vector.piece_length,trackers,magnet});
    // Older clients still get the exact field they already check.
    assert.equal(shown.magnet,"magnet:?xt=urn:btmh:1220"+vector.bt_v2_infohash);

    const live=await ask();
    assert.equal(live.status,200);
    assert.match(live.headers.get("cache-control")!,/s-maxage=300/);
    const body=await live.json();
    assert.deepEqual(Object.keys(body).sort(),["checked_at","sharing","snapshot_id"]);
    assert.equal(body.sharing,7);
    const asked:string[]=[];
    const silent=await ask(pin.id,"",async(tracker,hash)=>{ asked.push(tracker+" "+hash); return null; });
    assert.equal((await silent.json()).sharing,null);
    assert.deepEqual(asked,trackers.map(tracker=>tracker+" "+vector.bt_v1_infohash));
    assert.equal((await ask(pin.id,"&x=1")).status,400);
    assert.equal((await ask("not-an-id")).status,400);
    assert.equal((await ask("605d00e4-2f36-446a-a776-52be1f7d9592")).status,404);

    for (const bad of ["'{http://127.0.0.1/announce}'","'{file:///announce}'","NULL","'{a,b,c,d,e}'"])
      await assert.rejects(pool.query("UPDATE models SET bt_trackers="+bad),/models_swarm/);
    assert.equal((await pool.query("SELECT has_function_privilege('weight_index_app','public.publish_shared_swarm(uuid,text,text,integer,text[],text)','EXECUTE') AS ok")).rows[0].ok,false);
    const stored=async()=>(await pool.query("SELECT bt_layout FROM models")).rows[0].bt_layout;
    assert.equal(await stored(),layout);
    await assert.rejects(pool.query("UPDATE models SET bt_layout='other'"),/models_layout/);
    await revokeSwarm(trusted,pin.id);
    assert.equal(await stored(),null);
    await assert.rejects(pool.query("UPDATE models SET bt_layout='openface'"),/models_layout/);
    assert.equal((await read()).swarm,undefined);
    assert.equal((await ask()).status,404);
    // Another hash never inherits the previous swarm's details.
    await publish();
    await pool.query("UPDATE models SET bt_v2_infohash=repeat('e',64)");
    assert.equal((await read()).swarm,undefined);
    await revokeSwarm(trusted,pin.id);
    await publish();
    await saveRevision(db,parseRevision(entry,{...card,gated:"manual"}));
    assert.doesNotMatch(JSON.stringify(await read()),/swarm|magnet|infohash/);
    assert.equal((await ask()).status,404);
    await assert.rejects(publish(),/Ineligible snapshot/);
  } finally { client.release(true); }
});

// Runs the real remote_check.py. Only the download is replaced, with the fixture's own bytes.
const driver=`import concurrent.futures,importlib.util,json,multiprocessing,sys
spec=importlib.util.spec_from_file_location("remote_check",sys.argv[1]); c=importlib.util.module_from_spec(spec); spec.loader.exec_module(c)
job,seeds,step=json.loads(sys.argv[2]),json.loads(sys.argv[3]),int(sys.argv[4])
c.DONE=multiprocessing.Value("Q",0)
def stream(url,size):
    path=c.urllib.parse.unquote(url.split("https://huggingface.co/"+job["repo"]+"/resolve/"+job["commit"]+"/")[1])
    data=bytes((i+seeds[path])%251 for i in range(size))
    return (data[i:i+step] for i in range(0,size,step))
c.stream=stream
class Pool:
    def __init__(self,*_): pass
    def __enter__(self): return self
    def __exit__(self,*_): pass
    def submit(self,f,*a):
        done=concurrent.futures.Future(); done.set_result(f(*a)); return done
c.ProcessPoolExecutor=Pool
c.check(job)`;

test("a check run on another computer lists only the exact torrent and files",async t=>{
  const vector=openface;
  const {db,pool}=await testPostgres(t);
  const dir=await mkdtempDisposable(join(tmpdir(),"remote-"));
  t.after(()=>dir.remove());
  const output=join(dir.path,"output.log"),path=join(dir.path,"theirs.torrent");
  const siblings=vector.files.map(({path:rfilename,size,sha256})=>({rfilename,size,blobId:"b".repeat(40),lfs:{size,sha256}}));
  await saveRevision(db,parseRevision({repo:vector.repo,originCountry:"US"},{id:vector.repo,sha:vector.commit,cardData:{license:"mit"},siblings}));
  const [pin]=await db.select().from(modelSnapshots);
  assert.ok(pin);
  const info=await build(vector as Vector);
  const torrent=(body:Buffer)=>dict([[key("announce-list"),announce(trackers)],[key("info"),body]]);
  await writeFile(path,torrent(info));
  const client=await pool.connect();
  try {
    await client.query("SET ROLE weight_index_verifier");
    const trusted=drizzle(client);
    const job=await remoteJob(trusted,pin.id,path);
    // The other computer is told what to read, never what we expect to see.
    assert.deepEqual(Object.keys(job).sort(),["commit","files","piece","repo"]);
    assert.doesNotMatch(JSON.stringify(job),/[0-9a-f]{64}/);
    const seeds=Object.fromEntries(vector.files.map((f,i)=>[f.path,i]));
    const python=(step:number,changed={})=>{
      const run=spawnSync(process.platform==="win32"?"python":"python3",["-IB","-c",driver,join(import.meta.dirname,"remote_check.py"),
        JSON.stringify(job),JSON.stringify({...seeds,...changed}),String(step)],{encoding:"utf8"});
      assert.equal(run.status,0,run.stderr);
      return run.stdout;
    };
    const good=python(70001);
    const line=good.split(/\r?\n/).find(l=>l.startsWith("RESULT "))!,result=JSON.parse(line.slice(7));
    assert.equal(result.v1,vector.bt_v1_infohash);
    assert.equal(result.v2,vector.bt_v2_infohash);
    const say=(change:object)=>"RESULT "+JSON.stringify({...result,...change});
    const files=(change:(file:{path:string,size:number,sha256:string},i:number)=>object)=>({files:result.files.map(change)});
    const publish=()=>publishChecked(trusted,pin.id,output,path);
    const listed=async()=>(await pool.query("SELECT bt_v2_infohash,bt_layout FROM models")).rows[0];
    for (const [text,problem] of [
      // One file with other bytes: its checksum is wrong, even though everything was computed honestly.
      [python(1<<20,{small:9}),/Checksum mismatch/],
      ["RESULT\n",/Expected one result/],[good+line,/Expected one result/],
      [say({repo:"org/other"}),/something else/],[say({commit:"a".repeat(40)}),/something else/],[say({piece:2097152}),/something else/],
      [say({v1:"0".repeat(40)}),/Unexpected metainfo/],[say({v2:"0".repeat(64)}),/Unexpected metainfo/],
      [say({files:result.files.slice(1)}),/Unexpected files/],[say({files:[...result.files,result.files[0]]}),/Unexpected files/],
      [say(files((f,i)=>i?f:{...f,path:"other"})),/Unexpected files/],[say(files((f,i)=>i?f:{...f,size:f.size+1})),/Unexpected files/],
      [say(files((f,i)=>i?f:{...f,sha256:"0".repeat(64)})),/Checksum mismatch/],
      [say({passed:true}),/unrecognized/i],[say({v2:result.v2.toUpperCase()}),/invalid/i],["RESULT {",/JSON/],
    ] as const) {
      await writeFile(output,text);
      await assert.rejects(publish(),problem);
      assert.equal((await listed()).bt_v2_infohash,null);
    }
    await writeFile(output,good);
    // A good result does not vouch for a different torrent, or for one in the other layout.
    await writeFile(path,torrent(Buffer.concat([info.subarray(0,-2),Buffer.from([info.at(-2)!^1]),info.subarray(-1)])));
    await assert.rejects(publish(),/Unexpected metainfo/);
    await writeFile(path,torrent(Buffer.from(info.toString("latin1").replace("22:org--demo@0123456789ab","9:org__demo"),"latin1")));
    await assert.rejects(publish(),/Unsupported layout/);
    await assert.rejects(remoteJob(trusted,pin.id,path),/Unsupported layout/);
    // Even if the other computer approves them, torrents that hold anything but our exact files are refused.
    const text=info.toString("latin1");
    for (const [body,problem] of [
      [text.replaceAll("5:small","5:smaIl"),/Unexpected metainfo/],
      [text.replace("5:small","5:extrad0:d6:lengthi0eee5:small"),/Unexpected metainfo/],
      [text.replace(/6:lengthi16385e/,"6:lengthi16386e"),/Unexpected metainfo/],
      [text.slice(0,-1)+"7:privatei1ee",/Unexpected metainfo/],
      [text.replace(/6:pieces(\d+):/,(_,n)=>"6:pieces"+(Number(n)+20)+":"+"x".repeat(20)),/Unexpected metainfo/],
      [text.replace(".pad/","_pad/").replace("4:.pad","4:_pad"),/Unexpected metainfo/],
      [text.replace("12:piece lengthi1048576e","12:piece lengthi1048577e"),/Unsupported piece size/],
    ] as const) {
      const changed=Buffer.from(body,"latin1"),h=(name:string)=>createHash(name).update(changed).digest("hex");
      assert.notDeepEqual(changed,info);
      await writeFile(path,torrent(changed));
      await writeFile(output,say({v1:h("sha1"),v2:h("sha256"),...(body.includes("i1048577e")?{piece:1048577}:{})}));
      await assert.rejects(publish(),problem);
      await assert.rejects(remoteJob(trusted,pin.id,path),problem);
    }
    await writeFile(output,good);
    await writeFile(path,torrent(info));
    await publish();
    assert.deepEqual(await listed(),{bt_v2_infohash:vector.bt_v2_infohash,bt_layout:"openface"});
    await revokeSwarm(trusted,pin.id);
    await pool.query("UPDATE models SET redistribution_allowed=false");
    await assert.rejects(publish(),/Ineligible snapshot/);
  } finally { client.release(true); }
});

test("the server contacts only reviewed trackers",async t=>{
  const vector=plain,info="?info_hash="+vector.bt_v1_infohash.replace(/../g,"%$&");
  assert.equal(countUrl("http://tracker.pirateface.co:6969/announce",vector.bt_v1_infohash),"http://tracker.pirateface.co:6969/scrape"+info);
  assert.equal(countUrl("udp://tracker.opentrackr.org:1337/announce",vector.bt_v1_infohash),"http://tracker.opentrackr.org:1337/scrape"+info);
  const refused=["udp://tracker.pirateface.co:6969/announce","http://tracker.pirateface.co/announce",
    "http://tracker.pirateface.co:80/announce","http://a.tracker.pirateface.co:6969/announce",
    "http://tracker.pirateface.co:6969@10.0.0.1/announce","http://x@tracker.pirateface.co:6969/announce",
    "udp://tracker.opentrackr.org:80/announce","udp://tracker.opentrackr.org:1337/announce/","http://tracker.pirateface.co:6969/other/announce","http://tracker.pirateface.co:6969/announce?x=1",
    "http://tracker.example.org:6969/announce","http://169.254.169.254/announce","http://localhost/announce","announce"];
  for (const url of refused) assert.equal(countUrl(url,vector.bt_v1_infohash),null,url);
  // The default reader must stop before any request leaves the server.
  const network=t.mock.method(globalThis,"fetch",async()=>{ throw new Error("Unexpected request"); });
  for (const url of refused) assert.equal(await count(url,vector.bt_v1_infohash),null);
  assert.equal(network.mock.callCount(),0);
});

test("the count reads totals for one torrent and nothing else",()=>{
  const hash=plain.bt_v1_infohash,raw=Buffer.from(hash,"hex").toString("latin1");
  const reply=(name:string,body:string)=>Buffer.from("d5:filesd20:"+name+body+"ee","latin1");
  assert.equal(readCount(reply(raw,"d8:completei12e10:downloadedi3e10:incompletei1ee"),hash),12);
  assert.equal(readCount(reply(raw,"d10:downloadedi3e8:completei4ee"),hash),4);
  assert.equal(readCount(reply("x".repeat(20),"d8:completei12ee"),hash),null);
  assert.equal(readCount(reply(raw,"d8:completei-1ee"),hash),null);
  assert.equal(readCount(Buffer.from("<html>8:completei9e"),hash),null);
});
