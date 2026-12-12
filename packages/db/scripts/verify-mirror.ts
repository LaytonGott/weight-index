import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { createHash } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";
import { manifestParts, matches } from "./bank";
import { loadSettings } from "./remote";
import { mirrorBase } from "../mirrors";

async function check(url:URL,size:number,hash:string){
  const {address}=await lookup(url.hostname,{family:4});
  const [a,b]=address.split(".").map(Number);
  if(!a || a>=224 || [10,127].includes(a) || (a===100 && b!>=64 && b!<=127) ||
    (a===169 && b===254) || (a===172 && b!>=16 && b!<=31) ||
    (a===192 && [0,88,168].includes(b!)) || (a===198 && [18,19,51].includes(b!)) ||
    (a===203 && b===0))throw Error();
  const stream=await new Promise<import("node:http").IncomingMessage>((resolve,reject)=>{
    get(url,{agent:false,family:4,lookup:(_host,_opts,cb)=>cb(null,address,4),
      signal:AbortSignal.timeout(3600000)},resolve).on("error",reject);
  });
  try {
    if(stream.statusCode!==200 || stream.headers["content-encoding"])throw Error();
    const digest=createHash("sha256");
    let count=0;
    for await(const chunk of stream){
      count+=chunk.length;
      if(count>size)throw Error();
      digest.update(chunk);
    }
    if(count!==size || !matches(digest.digest("hex"),hash))throw Error();
  } finally {stream.destroy();}
}
const pool=new Pool({connectionString:loadSettings(),max:1});
try {
  const id=z.uuid().parse(process.argv[2]);
  const {rows}=await pool.query(`SELECT a.mirror_url,f.path,f.size_bytes,coalesce(f.sha256,h.sha256) digest
    FROM snapshot_mirrors a JOIN publishable_snapshots p USING(snapshot_id)
    JOIN model_files f USING(snapshot_id) LEFT JOIN file_checksums h ON h.file_id=f.id WHERE a.id=$1`,[id]);
  if(!rows.length || rows.some(r=>!r.digest))throw Error();
  for(const r of rows){
    const base=mirrorBase(r.mirror_url);
    if(!base)throw Error();
    await check(new URL(manifestParts(r.path).map(encodeURIComponent).join("/"),base),Number(r.size_bytes),r.digest);
  }
  const updated=await pool.query(`UPDATE snapshot_mirrors a SET status='active',verified_at=now()
    FROM publishable_snapshots p WHERE a.id=$1 AND p.snapshot_id=a.snapshot_id AND a.mirror_url=$2`,[id,rows[0].mirror_url]);
  if(updated.rowCount!==1)throw Error();
  console.log("Verified",rows.length,"files");
} catch {console.error("Mirror verification failed");process.exitCode=1;}
finally{await pool.end();}
