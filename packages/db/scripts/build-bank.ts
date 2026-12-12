import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { buildBank } from "./bank";

const [snapshot, root, depth, ...extra] = process.argv.slice(2);
const connectionString = process.env.DATABASE_URL;
if (!connectionString || !snapshot || !z.uuid().safeParse(snapshot).success || !root || !isAbsolute(root) || extra.length ||
    (depth !== undefined && (!/^[1-9]\d{0,2}$/.test(depth) || Number(depth) > 500))) {
  console.error("Set DATABASE_URL and run pnpm bank <snapshot-uuid> <absolute-private-directory> [depth]");
  process.exit(1);
}
const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 10000 });
pool.on("error", () => console.error("Verifier database connection lost"));
try {
  const result = await buildBank(drizzle(pool), snapshot, root, depth ? Number(depth) : undefined);
  console.log(`Validated ${result.files} files and banked ${result.challenges} challenges.`);
} catch {
  // Filesystem and database errors may contain private paths or secret tuples.
  console.error("Bank generation failed. Check the sealed snapshot, private files and verifier database access.");
  process.exitCode = 1;
} finally {
  await pool.end();
}
