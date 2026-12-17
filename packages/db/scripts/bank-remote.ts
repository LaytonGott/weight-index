import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";

import { completePin, loadSettings, OriginError } from "./remote";

const pool=new Pool({connectionString:loadSettings(),max:5,connectionTimeoutMillis:10000});
pool.on("error",()=>console.error("Database connection lost"));
const [only,depth="4",...extra]=process.argv.slice(2);
if(extra.length || !/^[1-9]\d{0,2}$/.test(depth) || Number(depth)>500)throw Error("Invalid depth");
try {
 const missing=only==="--missing";
 const {rows}=await pool.query(`SELECT m.hf_repo_id repo,m.current_hf_commit_sha AS commit
  FROM models m JOIN model_snapshots s ON m.id=s.model_id AND m.current_hf_commit_sha=s.hf_commit_sha
  JOIN verified_backup_counts v ON v.snapshot_id=s.id
  WHERE ($1::text IS NULL OR m.hf_repo_id=$1) AND (NOT $2 OR NOT v.bank_ready)
  ORDER BY m.hf_repo_id`,[missing?null:only??null,missing]);
 if(!rows.length&&only&&!missing)throw Error("Unknown model");
 async function worker(){
   while(rows.length){
    const pin=rows.shift();
    for(let attempt=0;attempt<3;attempt++){
     try{
       const result=await completePin(drizzle(pool),pin,Number(depth));
       console.log(pin.repo,result.challenges);
       break;
     }catch(error){
       const reason=error instanceof OriginError?error.message:"Network or database failure";
       if(reason==="Access denied"){console.warn(pin.repo,reason);break;}
       if(attempt===2 || reason==="HTTP 429"){console.error(pin.repo,reason);process.exitCode=1;break;}
       await new Promise(resolve=>setTimeout(resolve,1500*(attempt+1)));
     }
    }
   }
 }
 await Promise.all(Array.from({length:4},worker));
} finally {await pool.end();}
