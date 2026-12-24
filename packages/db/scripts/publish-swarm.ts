import { isAbsolute } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { z } from "zod";
import { publishShared, publishSwarm, revokeSwarm } from "./swarm";

const [action,id,root,metadata,...extra]=process.argv.slice(2);
const connectionString=process.env.DATABASE_URL;
if (!connectionString || !id || !z.uuid().safeParse(id).success || extra.length ||
    !(action==="revoke" && root===undefined || (action==="publish"||action==="shared") && root && metadata && isAbsolute(root) && isAbsolute(metadata))) {
  console.error("Use pnpm swarm publish|shared <snapshot> <absolute-root> <absolute-metainfo> or pnpm swarm revoke <snapshot>");
  process.exit(1);
}
const pool=new Pool({connectionString,max:1,connectionTimeoutMillis:10000});
pool.on("error",()=>console.error("Verifier connection lost"));
try {
  if (action==="revoke") await revokeSwarm(drizzle(pool),id);
  else await (action==="shared"?publishShared:publishSwarm)(drizzle(pool),id,root!,metadata!);
  console.log(action==="revoke"?"Swarm revoked.":"Metainfo verified and published.");
} catch {
  console.error("Swarm update failed. Check policy, verifier access, metadata and local originals.");
  process.exitCode=1;
} finally { await pool.end(); }
