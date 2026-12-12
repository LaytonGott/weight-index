import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { fetchRevision, saveRevision, seeds } from "./huggingface";

import { completePin, loadSettings, OriginError } from "./remote";
const connectionString = loadSettings();
const pinned = process.argv.includes("--pinned");
const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 10000 });
const db = drizzle(pool);
try {
  for (const entry of seeds) {
    let stage = "fetch or validation";
    try {
      if(pinned) {
        const {rows:[row]}=await pool.query("SELECT current_hf_commit_sha FROM models WHERE hf_repo_id=$1",[entry.repo]);
        if(!row) throw new Error("Unknown pin");
        console.log(entry.repo,await completePin(db,{repo:entry.repo,commit:row.current_hf_commit_sha},0));
        continue;
      }
      const revision = await fetchRevision(entry);
      stage = "database transaction";
      const status = await saveRevision(db, revision);
      const policy = revision.model.redistributionAllowed ? "redistribution allowed" : "cold backups only";
      console.log(entry.repo, revision.commit, revision.files.length, status, policy);
      stage="checksum completion";
      await completePin(db,{repo:entry.repo,commit:revision.commit},0);
    } catch(error) {
      if(error instanceof OriginError && error.message==="Access denied") {
        console.warn(entry.repo,"access denied, metadata only");
        continue;
      }
      // Raw errors may contain connection strings or untrusted card text.
      console.error(entry.repo, stage, "failed");
      process.exitCode = 1;
    }
  }
} finally {
  await pool.end();
}
