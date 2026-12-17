import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { and, eq, isNotNull } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { rangeDigest } from "../proof";
import { modelFiles, models, modelSnapshots, type ModelFile, type NewVerificationChallenge } from "../schema";
import { manifestParts, matches, publishBank, randomOffset } from "./bank";

export function loadSettings() {
  if (existsSync("../../.env")) process.loadEnvFile("../../.env");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL");
  return url;
}
export class OriginError extends Error {}
type Pin = {repo:string; commit:string};
type Source = Pick<ModelFile,"path"|"sizeBytes"|"isLfs"|"gitBlobSha1"|"sha256">;

// Only the private operator connects to HF. Never forward credentials to signed CDN URLs.
let resumeAt=0;
export async function originBytes(pin:Pin,file:Source,offset?:number):Promise<Buffer> {
  for(let retry=0;retry<6;retry++){
    while(resumeAt>Date.now())await new Promise(resolve=>setTimeout(resolve,resumeAt-Date.now()));
    try{return await fetchBytes(pin,file,offset);}
    catch(error){
      if(!(error instanceof OriginError && error.message==="HTTP 429"))throw error;
    }
  }
  throw new OriginError("Rate limit still active");
}
async function fetchBytes(pin:Pin,file:Source,offset?:number) {
  const size = file.sizeBytes;
  const length = offset === undefined ? size : Math.min(4096,size);
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(pin.repo) || !/^[a-f0-9]{40}$/.test(pin.commit) ||
    !Number.isSafeInteger(size) || size<0 || length>64*1024*1024 ||
    (offset !== undefined && (!Number.isSafeInteger(offset) || offset<0 || !length || offset>size-length)))
    throw new OriginError("Invalid pin, range or metadata size");
  const path = manifestParts(file.path).map(encodeURIComponent).join("/");
  let url=new URL("https://huggingface.co/"+pin.repo+"/resolve/"+pin.commit+"/"+path);
  const signal=AbortSignal.timeout(45000);
  const end=(offset??0)+length-1;
  for(let hop=0;hop<5;hop++) {
    const headers:Record<string,string>={"Accept-Encoding":"identity"};
    if (!hop && process.env.HF_TOKEN) headers.Authorization="Bearer "+process.env.HF_TOKEN;
    if(offset!==undefined) headers.Range="bytes="+offset+"-"+end;
    const r=await fetch(url,{headers,signal,redirect:"manual"});
    try {
      if(r.status===429){
        const seconds=Number(r.headers.get("retry-after")??r.headers.get("ratelimit")?.match(/;t=(\d+)/)?.[1]??300);
        resumeAt=Math.max(resumeAt,Date.now()+1000*(Number.isFinite(seconds)?Math.max(5,seconds+2):300));
      }
      if (r.status===401 || r.status===403) throw new OriginError("Access denied");
      if (!r.ok && ![301,302,303,307,308].includes(r.status)) throw new OriginError("HTTP "+r.status);
      if (!hop && file.isLfs) {
        const oid=(r.headers.get("x-linked-etag")??r.headers.get("etag")??"").replace(/^"|"$/g,"");
        if(r.headers.get("x-repo-commit")!==pin.commit || !file.sha256 || !/^[a-f0-9]{64}$/.test(oid) ||
          !matches(oid,file.sha256)) throw new OriginError("Pinned LFS identity mismatch");
      }
      if (!r.ok) {
        const next=r.headers.get("location");
        if(!next) throw new OriginError("Missing redirect");
        url=new URL(next,url);
        if(url.protocol!=="https:" || url.port || url.username || url.password ||
          !(url.hostname==="huggingface.co" || url.hostname.endsWith(".hf.co") || url.hostname.endsWith(".huggingface.co")))
          throw new OriginError("Untrusted redirect");
        continue;
      }
      if ((offset===undefined ? r.status!==200 : r.status!==206 ||
        r.headers.get("content-range")!=="bytes "+offset+"-"+end+"/"+size) ||
        (r.headers.has("content-length") && r.headers.get("content-length")!==String(length)) ||
        (r.headers.get("content-encoding")??"identity")!=="identity")
        throw new OriginError("Unexpected range or encoding");
      const bytes=Buffer.alloc(length);
      let used=0;
      if(r.body) {
        const reader=r.body.getReader();
        try {
          for (;;) {
            const {done,value}=await reader.read();
            if(done) break;
            if(used+value.length>length) throw new OriginError("Oversized response");
            bytes.set(value,used);
            used+=value.length;
          }
        } finally { reader.releaseLock(); }
      }
      if(used!==length) throw new OriginError("Short response");
      if(length===size) {
        if(file.isLfs ? !matches(createHash("sha256").update(bytes).digest("hex"),file.sha256!) :
          !file.gitBlobSha1 || !matches(createHash("sha1").update("blob "+size+"\0").update(bytes).digest("hex"),file.gitBlobSha1))
          throw new OriginError("Origin content mismatch");
      }
      return bytes;
    } finally { await r.body?.cancel().catch(()=>{}); }
  }
  throw new OriginError("Too many redirects");
}

export async function completePin(db:NodePgDatabase,pin:Pin,depth:number) {
  const files=await db.select({file:modelFiles}).from(models)
    .innerJoin(modelSnapshots,eq(modelSnapshots.modelId,models.id))
    .innerJoin(modelFiles,eq(modelFiles.snapshotId,modelSnapshots.id))
    .where(and(eq(models.hfRepoId,pin.repo),eq(modelSnapshots.hfCommitSha,pin.commit),isNotNull(modelSnapshots.sealedAt)))
    .orderBy(modelFiles.isLfs,modelFiles.path).limit(10001);
  if(!Number.isInteger(depth)||depth<0||depth>500||!files.some(x=>x.file.sizeBytes>0)||files.length>10000||
      files.length*depth>100000) throw new OriginError("Invalid batch");
  const proofs:NewVerificationChallenge[]=[];
  const checks:{fileId:string;sha256:string}[]=[];
  async function processFile(file:ModelFile) {
    const size=file.sizeBytes;
    const length=Math.min(size,4096);
    const whole=file.isLfs ? undefined : await originBytes(pin,file);
    if(whole) {
      const sha256=createHash("sha256").update(whole).digest("hex");
      if(file.sha256 && !matches(sha256,file.sha256)) throw new OriginError("Checksum mismatch");
      if(!file.sha256) checks.push({fileId:file.id,sha256});
    }
    for(let i=0;size && i<depth;i++) {
      const offset=randomOffset(size,length);
      const nonce=randomBytes(32).toString("hex");
      const bytes=whole?.subarray(offset,offset+length) ?? await originBytes(pin,file,offset);
      proofs.push({fileId:file.id,offset,length,nonce,status:"banked",referenceSource:"precomputed",
        expectedDigest:rangeDigest({size,offset,length,nonce},bytes)});
    }
  }
  // Bound concurrency and settle the entire batch before moving to another snapshot.
  for(let i=0;i<files.length;i+=8) {
    const batch=await Promise.allSettled(files.slice(i,i+8).map(({file})=>processFile(file)));
    for(const r of batch) if(r.status==="rejected") throw r.reason;
  }
  await publishBank(db,checks,proofs);
  return {checksums:checks.length,challenges:proofs.length};
}
