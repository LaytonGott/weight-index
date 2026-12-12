import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { fetchRevision, saveRevision, seeds } from "./huggingface";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("Set DATABASE_URL before running ingestion.");
  process.exit(1);
}
const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 10000 });
const db = drizzle(pool);
try {
  for (const entry of seeds) {
    let stage = "fetch or validation";
    try {
      const revision = await fetchRevision(entry);
      stage = "database transaction";
      const status = await saveRevision(db, revision);
      const policy = revision.model.redistributionAllowed ? "redistribution allowed" : "cold backups only";
      console.log(entry.repo, revision.commit, revision.files.length, status, policy);
    } catch {
      // Raw errors may contain connection strings or untrusted card text.
      console.error(entry.repo, stage, "failed");
      process.exitCode = 1;
    }
  }
} finally {
  await pool.end();
}
