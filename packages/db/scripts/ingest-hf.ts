import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { discover } from "./discover";
import { fetchRevision, saveRevision } from "./huggingface";

import { completePin, loadSettings, OriginError } from "./remote";
const connectionString = loadSettings();
const pinned = process.argv.includes("--pinned");
const pool = new Pool({ connectionString, max: 5, connectionTimeoutMillis: 10000 });
const db = drizzle(pool);
try {
  const {rows}=await pool.query("SELECT hf_repo_id repo,current_hf_commit_sha AS commit,origin_country,license_name FROM models");
  for(const pin of rows.filter(r=>!r.license_name && r.origin_country)){
    const rev=await fetchRevision({repo:pin.repo,originCountry:pin.origin_country},pin.commit);
    if(rev.model.licenseName && !rev.model.redistributionAllowed){
      await pool.query("UPDATE models SET license_name=$1,license_type=$2 WHERE hf_repo_id=$3 AND current_hf_commit_sha=$4 AND license_name IS NULL AND NOT redistribution_allowed",
        [rev.model.licenseName,rev.model.licenseType,pin.repo,pin.commit]);
      console.log(pin.repo,rev.model.licenseName);
    }
  }
  const revisions=pinned?[]:await discover(new Set(rows.map(r=>r.repo)));
  for(let i=0;i<revisions.length;i+=5){
    await Promise.all(revisions.slice(i,i+5).map(async rev=>{
      await saveRevision(db,rev);
      console.log("Indexed",rev.model.hfRepoId);
    }));
  }
  for(let i=0;i<rows.length;i+=6){
    await Promise.all(rows.slice(i,i+6).map(async pin=>{
      const {model:m}=await fetchRevision({repo:pin.repo,originCountry:pin.origin_country??""},pin.commit);
      await pool.query("UPDATE models SET format=$1,variant_type=$2,vram_gb_estimate=$3,downloads=$4,kv_bytes=coalesce($7,kv_bytes),max_context=coalesce($8,max_context) WHERE hf_repo_id=$5 AND current_hf_commit_sha=$6",
        [m.format,m.variantType,m.vramGbEstimate,m.downloads,pin.repo,pin.commit,m.kvBytes,m.maxContext]);
    }));
  }
  if(!process.argv.includes("--metadata-only")){
    for(const pin of [...rows,...revisions.map(r=>({repo:r.model.hfRepoId,commit:r.commit}))]){
      try { await completePin(db,pin,0); }
      catch(error){
        console.warn(pin.repo,"checksums pending");
        if(!(error instanceof OriginError && error.message==="Access denied"))process.exitCode=1;
      }
    }
  }
} finally {
  await pool.end();
}
