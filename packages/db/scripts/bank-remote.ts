import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { seeds } from "./huggingface";
import { completePin, loadSettings, OriginError } from "./remote";

const pool=new Pool({connectionString:loadSettings(),max:1,connectionTimeoutMillis:10000});
pool.on("error",()=>console.error("Database connection lost"));
const [only,depth="4",...extra]=process.argv.slice(2);
if(extra.length || (only && !seeds.some(s=>s.repo===only)) || !/^[1-9]\d{0,2}$/.test(depth) || Number(depth)>500)
  throw new Error("Use pnpm bank:remote [owner/model] [depth 1-500]");
try {
  for(const {repo} of seeds) {
    if(only && only!==repo) continue;
    try {
      const {rows:[row]}=await pool.query("SELECT current_hf_commit_sha FROM models WHERE hf_repo_id=$1",[repo]);
      if(!row) throw new OriginError("Missing pin");
      console.log(repo,await completePin(drizzle(pool),{repo,commit:row.current_hf_commit_sha},Number(depth)));
    } catch(error) {
      console.error(repo,error instanceof OriginError ? error.message : "Bank failed");
      if(!(error instanceof OriginError && error.message==="Access denied")) process.exitCode=1;
    }
  }
} finally { await pool.end(); }
