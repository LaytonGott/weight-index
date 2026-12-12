import assert from "node:assert/strict";
import { copyFile, cp, mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { Pool } from "pg";
import { checkWebRole } from "../api";
import { freePort, type testPostgres } from "./test-postgres";

// Disposable cluster only. A physical backup precedes two revocations.
// Replay must include both changes and exclude the later capacity update.
export async function restoreDrill(source:Awaited<ReturnType<typeof testPostgres>>,
  destination:string,key:string,capacity:number,spent:{key:string,id:string},revoke:()=>Promise<void>) {
  const {databaseDir,pool,appUrl}=source;
  const url=new URL(appUrl);
  assert.equal(url.hostname,"127.0.0.1");
  assert.ok(basename(databaseDir).startsWith("weight-index-test-"));
  const client=await pool.connect();
  try {
    await client.query("SELECT pg_backup_start('weight-index-rehearsal',true)");
    const excluded=new Set(["pg_wal","postmaster.pid","postmaster.opts","pg_stat_tmp"]);
    await cp(databaseDir,destination,{recursive:true,filter:path=>!excluded.has(basename(path))});
    const {rows:[backup]}=await client.query("SELECT labelfile,spcmapfile FROM pg_backup_stop(false)");
    assert.equal(backup.spcmapfile,"");
    await writeFile(join(destination,"backup_label"),backup.labelfile);
  } finally { client.release(true); }

  await revoke();
  assert.equal((await pool.query(`UPDATE nodes SET status='suspended'
    WHERE ed25519_public_key=$1 AND status='active' AND capacity_bytes=$2`,[key,capacity])).rowCount,1);
  await pool.query("SELECT pg_create_restore_point('after_revocations')");
  assert.equal((await pool.query("UPDATE nodes SET capacity_bytes=0 WHERE ed25519_public_key=$1",[key])).rowCount,1);
  const {rows:[{last}]}=await pool.query("SELECT pg_walfile_name(pg_switch_wal()) AS last");
  const wal=join(destination,"pg_wal");
  await mkdir(join(wal,"archive_status"),{recursive:true});
  await mkdir(join(wal,"summaries"));
  for(const segment of await readdir(join(databaseDir,"pg_wal"))) {
    if(/^[0-9A-F]{24}$/.test(segment) && segment<=last)
      await copyFile(join(databaseDir,"pg_wal",segment),join(wal,segment));
  }
  // Only local segments are available. No external archive or network fallback.
  await writeFile(join(destination,"recovery.signal"),"");
  const port=await freePort();
  const restored=new EmbeddedPostgres({databaseDir:destination,port,persistent:true,
    postgresFlags:["-h","127.0.0.1","-c","restore_command=exit 1",
      "-c","recovery_target_name=after_revocations","-c","recovery_target_action=promote"],
    onLog:()=>{},onError:()=>{}});
  await restored.start().catch(()=>{throw new Error("Point-in-time recovery failed");});
  url.port=String(port);
  const web=new Pool({connectionString:url.href,onConnect:checkWebRole,connectionTimeoutMillis:5000});
  try {
    const {rows}=await web.query(`SELECT pg_is_in_recovery() AS recovering,status,
      capacity_bytes::text AS capacity,
      (SELECT count(*)::int FROM models WHERE bt_v2_infohash IS NOT NULL) AS swarms,
      (SELECT sum(verified_backup_count)::int FROM verified_backup_counts) AS copies
      FROM nodes WHERE ed25519_public_key=$1`,[key]);
    assert.deepEqual(rows,[{recovering:false,status:"suspended",capacity:String(capacity),swarms:0,copies:800}]);
    const proof=await web.query("SELECT lock_challenge($1,$2) AS outcome",[spent.key,spent.id]);
    assert.deepEqual(proof.rows,[{outcome:{error:"already_answered"}}]);
  } finally {
    await web.end();
    await restored.stop();
  }
}
