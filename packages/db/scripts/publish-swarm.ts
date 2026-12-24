import { isAbsolute } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { z } from "zod";
import { publishChecked, publishShared, publishSwarm, remoteJob, revokeSwarm } from "./swarm";

// Each action and the absolute paths it needs after the snapshot id.
const actions={revoke:0,job:1,publish:2,shared:2,checked:2};
const [action,id,...paths]=process.argv.slice(2);
const connectionString=process.env.DATABASE_URL;
if (!connectionString || !id || !z.uuid().safeParse(id).success || !action || !Object.hasOwn(actions,action) ||
    paths.length!==actions[action as keyof typeof actions] || !paths.every(isAbsolute)) {
  console.error("Use pnpm swarm publish|shared <snapshot> <absolute-root> <absolute-metainfo>, "+
    "job <snapshot> <absolute-metainfo>, checked <snapshot> <absolute-output> <absolute-metainfo> or revoke <snapshot>");
  process.exit(1);
}
const pool=new Pool({connectionString,max:1,connectionTimeoutMillis:10000});
pool.on("error",()=>console.error("Verifier connection lost"));
try {
  const db=drizzle(pool),[first,second]=paths as [string,string];
  if (action==="job") console.log(JSON.stringify(await remoteJob(db,id,first)));
  else if (action==="revoke") await revokeSwarm(db,id);
  else await {publish:publishSwarm,shared:publishShared,checked:publishChecked}[action as "publish"](db,id,first,second);
  if (action!=="job") console.log(action==="revoke"?"Swarm revoked.":"Metainfo verified and published.");
} catch {
  console.error("Swarm update failed. Check policy, verifier access, metadata and local originals.");
  process.exitCode=1;
} finally { await pool.end(); }
