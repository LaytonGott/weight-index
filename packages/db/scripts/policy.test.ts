import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { mkdtempDisposable, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { regularFile, installContent, manifests, workspace } from "./preflight";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { checkRepo, baseCommit, securityTests, checkHistory, checkPath, checkScripts, checkSource, checkWorkflow, migrations } from "./policy";
import { handleCatalog } from "../catalog";
import { checkWebRole } from "../api";
import { testPool, testPostgres } from "./test-postgres";

const read=(path:string)=>readFileSync("../../"+path,"utf8").replaceAll("\r\n","\n");

test("repository license matches the Apache text and each package declaration",()=>{
  // SHA-256 of https://www.apache.org/licenses/LICENSE-2.0.txt with LF endings.
  const canonical="cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30";
  assert.equal(createHash("sha256").update(read("LICENSE")).digest("hex"),canonical);
  for(const path of manifests) assert.equal(JSON.parse(read(path)).license,"Apache-2.0",path);
  const metadata=JSON.parse(execFileSync("cargo",
    ["metadata","--locked","--offline","--no-deps","--format-version","1"],
    {cwd:"../..",encoding:"utf8"}));
  assert.deepEqual(metadata.packages.map((pkg:{name:string,license:string|null})=>
    [pkg.name,pkg.license]),[["weight-index","Apache-2.0"]]);
});

test("fork workflow fails closed on privilege, token, runner and gate changes",()=>{
  const workflow=read(".github/workflows/ci.yml");
  checkWorkflow(workflow);
  for(const [before,after] of [
    ["node packages/db/scripts/preflight.ts","echo unchecked"],[" --ignore-scripts",""],
    ["package-manager-cache: false","package-manager-cache: true"],
    ["pull_request:","pull_request_target:"],["contents: read","contents: write"],
    ["persist-credentials: false","persist-credentials: true"],["fetch-depth: 0","fetch-depth: 1"],
    ["scripts/release.rehearsal.ts","scripts/other.ts"],
    ["ubuntu-latest","self-hosted"],["pnpm test:browser","echo skipped"],
    ["pnpm install --frozen-lockfile","pnpm install"],["cargo test --locked","cargo test"],
    ["pnpm policy","pnpm policy || true"],["pnpm lint","pnpm lint\n        continue-on-error: true"],
    ["jobs:","  TOKEN: ${{ secrets.PRIVATE }}\njobs:"],["checks:","checks:\n    permissions: write-all"],
    ["actions/checkout@","actions/checkout@main #"],["pnpm typecheck","pnpm typecheck\n        if: false"],
  ] as const) {
    const changed=workflow.replace(before,after);
    assert.notEqual(changed,workflow);
    assert.throws(()=>checkWorkflow(changed),/Unsafe or incomplete CI/);
  }
  for (const path of ["package.json","apps/web/package.json","packages/db/package.json"]) {
    const source=read(path);
    checkScripts(path,source);
    const parsed=JSON.parse(source);
    parsed.scripts.typecheck="echo success";
    assert.throws(()=>checkScripts(path,JSON.stringify(parsed)),/altered check/);
  }
  assert.throws(()=>checkScripts("apps/web/package.json",'{"scripts":{"postinstall":"node unsafe"}}'),/install script/);
});

test("source and artifact rules reject forbidden inputs before review",()=>{
  checkPath(".env.example");
  for (const file of ["nested/.env.local","cli/node.key","x.TORRENT","model.safetensors","a.gguf",
    "public/a.bin","apps/web/public/a.onnx"]) assert.throws(()=>checkPath(file),/Forbidden artifact/);
  for(const path of ["package-lock.json","yarn.lock"]) assert.throws(()=>checkPath(path),/Non-pnpm lockfile/);
  assert.throws(()=>checkPath(".github/workflows/extra.yml"),/Unreviewed workflow/);
  for (const path of ["apps/web/app/download/route.ts","apps/web/pages/api/leak.ts","apps/web/middleware.js",
    "apps/web/next.config.ts","apps/web/src/pages/proxy.tsx","apps/web/pages/index.tsx"])
    assert.throws(()=>checkPath(path),/Unreviewed route/);
  const route="apps/web/app/api/models/route.ts";
  checkSource(route,read(route));
  assert.throws(()=>checkSource(route,read(route).replace("handleCatalog(request", "other(request")),/adapter/);
  const panel="apps/web/app/panels.tsx";
  checkSource(panel,read(panel));
  for(const bad of ['fetch(target)','"https://elsewhere.invalid/"','redirect(url)'])
    assert.throws(()=>checkSource(panel,read(panel)+bad),/Unexpected network/);
  const removal="apps/web/app/takedown/page.tsx";
  checkSource(removal,read(removal));
  for(const bad of [read(removal)+'"https://elsewhere.invalid/"',read(removal).replace("LaytonGott","Other"),read(removal)+'fetch(form)'])
    assert.throws(()=>checkSource(removal,bad),/Unexpected network/);
  const page="apps/web/app/page.tsx";
  assert.throws(()=>checkSource(page,"row.magnet"),/Unreviewed magnet output/);
  assert.throws(()=>checkSource(page,'"use server"'),/Unreviewed server action/);
  for (const bad of ["row.bt_v2_infohash","{revision:privateToken}"])
    assert.throws(()=>checkSource(page,bad),/Private projection field/);
  for (const bad of ["console.log(headers)",'req.headers.get("user-agent")'])
    assert.throws(()=>checkSource(page,bad),/Request metadata or unsafe logging/);
  for (const bad of ['import fs from "node:fs"',"fetch(target)","redirect(url)","createReadStream(file)"])
    assert.throws(()=>checkSource(page,bad),/Unexpected network or file access/);
  for (const bad of ["t."+"skip()","t."+"todo()","{sk"+"ip: process.env.X}", "#["+"cfg_attr(test, ignore)]"])
    assert.throws(()=>checkSource(page,bad),/Disabled test/);
  assert.throws(()=>checkSource("packages/db/api.ts","fetch(target)"),/network/);
  const sharing="packages/db/sharing.ts";
  checkSource(sharing,read(sharing));
  assert.throws(()=>checkSource(sharing,read(sharing)+"fetch(target)"),/network/);
  assert.throws(()=>checkSource("packages/db/api.ts",read(sharing)),/network/);
  // Another tracker, or another page on a reviewed one, needs its own review.
  for (const other of [read(sharing).replaceAll("opentrackr.org","example.org"),read(sharing).replace("1337/scrape","1337/other")])
    assert.throws(()=>checkSource(sharing,other),/network/);
  assert.throws(()=>checkSource("cli/src/proof.rs","#["+"ignore]"),/Disabled/);
  assert.throws(()=>checkSource("packages/db/scripts/proof.test.ts","test."+"skip('proof')"),/Disabled/);
});

test("pre-install inputs, protected tests, file bounds and base selection",async t=>{
  for(const path of ["apps/mirror/package.json","apps/mirror/app/api/dl/route.ts","new/package.json"])
    assert.throws(()=>checkPath(path),/Unreviewed workspace/);
  for(const path of [".npmrc","apps/web/.npmrc",".pnpmfile.cjs","patches/example.patch","pnpm-workspace.yml"])
    assert.throws(()=>checkPath(path),/Unreviewed install configuration/);
  installContent(workspace,read(workspace));
  assert.throws(()=>installContent(workspace,read(workspace)+"overrides: {}"),/Workspace settings changed/);
  for(const key of ["pnpm","resolutions","overrides","workspaces","packageManager"])
    assert.throws(()=>checkScripts("apps/web/package.json",JSON.stringify({[key]:{}})),/Unreviewed package settings/);
  for(const file of securityTests) {
    const files=new Map(securityTests.filter(path=>path!==file).map(path=>[path,""]));
    assert.throws(()=>checkRepo(files),{message:"Required file missing: "+file});
  }
  const dir=await mkdtempDisposable(join(tmpdir(),"policy-"));
  t.after(()=>dir.remove());
  const folder=join(dir.path,"real");
  await mkdir(folder);
  await writeFile(join(folder,"ok"),"file");
  await writeFile(join(folder,"big"),Buffer.alloc(2097153));
  await symlink(folder,join(dir.path,"alias"),process.platform==="win32"?"junction":"dir");
  assert.equal(regularFile(dir.path,"real/ok"),join(folder,"ok"));
  for(const file of ["alias","alias/ok","real/big"])
    assert.throws(()=>regularFile(dir.path,file),/Unexpected file type or size/);
  assert.throws(()=>regularFile(dir.path,"gone"),/Missing tracked file/);
  assert.throws(()=>regularFile(dir.path,"../secret"),/Invalid path/);
  assert.equal(baseCommit({}),undefined);
  const ci={GITHUB_ACTIONS:"true",GITHUB_EVENT_NAME:"pull_request"};
  for(const base of [undefined,"", "HEAD", "1".repeat(39),"0".repeat(40)])
    assert.throws(()=>baseCommit({...ci,POLICY_BASE:base}),/Expected base commit/);
  assert.equal(baseCommit({...ci,GITHUB_EVENT_NAME:"push",POLICY_BASE:"0".repeat(40)}),undefined);
  assert.equal(baseCommit({...ci,POLICY_BASE:"a".repeat(40)}),"a".repeat(40));
});

test("migration journal, snapshots, base history and current Drizzle schema must agree",()=>{
  const files=new Map<string,string>();
  for (const folder of [migrations,migrations+"meta/"]) {
    for (const file of readdirSync("../../"+folder,{withFileTypes:true}))
      if (file.isFile()) files.set(folder+file.name,read(folder+file.name));
  }
  checkHistory(files,files);
  const path=migrations+"meta/_journal.json";
  const journal=JSON.parse(files.get(path)!);
  const prior=structuredClone(journal);
  const appended=prior.entries.pop();
  const previous=new Map(files);
  previous.delete(migrations+appended.tag+".sql");
  previous.delete(migrations+"meta/"+String(appended.idx).padStart(4,"0")+"_snapshot.json");
  previous.set(path,JSON.stringify(prior));
  checkHistory(files,previous);
  const initial=migrations+journal.entries[0].tag+".sql";
  const last=migrations+"meta/"+String(journal.entries.length-1).padStart(4,"0")+"_snapshot.json";
  const modified=(file:string,source:string)=>new Map(files).set(file,source);
  assert.throws(()=>checkHistory(modified(initial,"SELECT 1"),files),/Shipped migration/);
  assert.throws(()=>checkHistory(modified(initial,"")),/sequence/);
  assert.throws(()=>checkHistory(modified(migrations+"extra.sql","SELECT 1")),/Unjournaled/);
  journal.entries[0].when++;
  assert.throws(()=>checkHistory(modified(path,JSON.stringify(journal)),files),/journal rewritten/);
  journal.entries[1].when=journal.entries[0].when;
  assert.throws(()=>checkHistory(modified(path,JSON.stringify(journal))),/sequence/);
  const snapshot=JSON.parse(files.get(last)!);
  assert.throws(()=>checkHistory(modified(last,JSON.stringify({...snapshot,prevId:snapshot.id}))),/chain/);
  delete snapshot.tables["public.profile_settings"];
  assert.throws(()=>checkHistory(modified(last,JSON.stringify(snapshot))),/schema drift/);
});

async function checkGrants(client:PoolClient) {
  const result=await client.query(`
    SELECT
      has_any_column_privilege('weight_index_app','profile_settings','SELECT, INSERT, UPDATE') OR
      has_table_privilege('weight_index_app','profile_settings','DELETE, TRUNCATE') OR
      has_any_column_privilege('weight_index_app','verification_challenges','SELECT, INSERT, UPDATE') OR
      has_any_column_privilege('weight_index_app','file_checksums','INSERT, UPDATE') OR
      has_function_privilege('weight_index_app','publish_swarm(uuid,text)','EXECUTE') OR
      has_function_privilege('weight_index_verifier','recent_activity(uuid)','EXECUTE') OR
      has_function_privilege('weight_index_verifier','profile_setting(text,uuid,boolean)','EXECUTE') OR
      NOT has_function_privilege('weight_index_app','recent_activity(uuid)','EXECUTE') AS unsafe`);
  assert.equal(result.rows[0].unsafe,false,"Unsafe runtime grants");
}

test("migrated runtime grants deny public and cross-role disclosures",async t=>{
  const {pool}=await testPostgres(t);
  const client=await pool.connect();
  try {
    await checkGrants(client);
    for(const change of [
      "GRANT EXECUTE ON FUNCTION recent_activity(uuid) TO PUBLIC",
      "GRANT EXECUTE ON FUNCTION recent_activity(uuid) TO weight_index_verifier",
      "GRANT EXECUTE ON FUNCTION profile_setting(text,uuid,boolean) TO weight_index_verifier",
      "GRANT SELECT(profile_id) ON profile_settings TO weight_index_app",
      "GRANT SELECT(expected_digest) ON verification_challenges TO weight_index_app",
      "GRANT INSERT ON file_checksums TO weight_index_app",
      "GRANT EXECUTE ON FUNCTION publish_swarm(uuid,text) TO weight_index_app",
      "REVOKE EXECUTE ON FUNCTION recent_activity(uuid) FROM weight_index_app",
    ]) {
      await client.query("BEGIN");
      try {
        await client.query(change);
        await assert.rejects(checkGrants(client),/Unsafe runtime grants/);
      } finally { await client.query("ROLLBACK"); }
    }
    await checkGrants(client);
  } finally { client.release(); }
});

test("pool checks the actual login and rejects elevation before the first query",async t=>{
  const {pool,appUrl}=await testPostgres(t);
  const concurrent=testPool({connectionString:appUrl});
  let ended=0;
  concurrent.on("connect",client=>client.once("end",()=>{ ended++; }));
  const clients=await Promise.all([concurrent.connect(),concurrent.connect()]);
  for(const client of clients) client.release();
  await concurrent.shutdown();
  assert.equal(ended,2);
  await assert.rejects(concurrent.query("SELECT 1"),/after calling end/);
  const probe=async(connectionString:string)=>{
    const web=testPool({connectionString,onConnect:checkWebRole});
    try { return (await web.query("SELECT current_user AS active")).rows[0].active; }
    finally { await web.shutdown(); }
  };
  const owner=await pool.connect();
  try {
    await owner.query("SET ROLE weight_index_app");
    await assert.rejects(checkWebRole(owner),/Unsafe web database role/);
  } finally { owner.release(true); }
  assert.equal(await probe(appUrl),"weight_index_app");
  await pool.query("GRANT SELECT(expected_digest) ON verification_challenges TO test_web");
  await assert.rejects(probe(appUrl),/Unsafe web database role/);
  await pool.query("REVOKE SELECT(expected_digest) ON verification_challenges FROM test_web");
  await pool.query("GRANT weight_index_verifier TO test_web");
  await assert.rejects(probe(appUrl),/Unsafe web database role/);
  await pool.query("REVOKE weight_index_verifier FROM test_web");
  await assert.rejects(probe(appUrl.split("?")[0]!),/Unsafe web database role/);
  // Roll back each mutation, including ownership changes. Run the check
  // under the same session and effective identities as a web connection.
  const client=await pool.connect();
  try {
    for(const change of [
      "SELECT 1",
      ...["SUPERUSER","CREATEROLE","CREATEDB","REPLICATION","BYPASSRLS"].map(flag=>"ALTER ROLE test_web "+flag),
      "ALTER ROLE weight_index_app CREATEDB",
      "ALTER ROLE weight_index_app LOGIN",
      "GRANT weight_index_app TO test_web WITH ADMIN TRUE",
      "GRANT CREATE ON SCHEMA public TO test_web",
      "GRANT CREATE ON DATABASE postgres TO weight_index_app",
      "ALTER DATABASE postgres OWNER TO test_web",
      "ALTER SCHEMA public OWNER TO test_web",
      "ALTER TABLE models OWNER TO test_web",
      "ALTER FUNCTION issue_challenge(text,uuid) OWNER TO test_web",
      "ALTER TYPE challenge_status OWNER TO test_web",
      "GRANT TRUNCATE ON models TO test_web",
      "GRANT EXECUTE ON FUNCTION publish_swarm(uuid,text) TO weight_index_app",
      "GRANT EXECUTE ON FUNCTION publish_swarm(uuid,text) TO PUBLIC",
      "GRANT EXECUTE ON FUNCTION invalidate_reports() TO weight_index_app",
      "GRANT EXECUTE ON FUNCTION reset_profile() TO PUBLIC",
      "GRANT SELECT ON publishable_snapshots TO weight_index_app",
      "GRANT SELECT ON models TO weight_index_app WITH GRANT OPTION",
      "REVOKE SELECT ON model_files FROM weight_index_app",
      "GRANT UPDATE(status) ON nodes TO weight_index_app",
      "GRANT UPDATE(ed25519_public_key) ON nodes TO test_web",
      "GRANT DELETE ON verification_challenges TO weight_index_app",
      ...["snapshot_mirrors","profile_settings","file_checksums","models","node_backups","model_snapshots",
        "model_files","reservations","seeding_leases"].flatMap(table=>
          ["INSERT","UPDATE","DELETE"].map(op=>"GRANT "+op+" ON "+table+" TO weight_index_app")),
    ]) {
      await client.query("BEGIN");
      try {
        await client.query(change);
        await client.query("SET LOCAL SESSION AUTHORIZATION test_web");
        await client.query("SET LOCAL ROLE weight_index_app");
        if(change==="SELECT 1") await checkWebRole(client);
        else await assert.rejects(checkWebRole(client),/Unsafe web database role/,change);
      } finally { await client.query("ROLLBACK"); }
    }
  } finally { client.release(true); }

  const privileged=new URL(appUrl);
  privileged.username="postgres";
  privileged.password=String(pool.options.password);
  const validOwner=testPool({connectionString:privileged.href});
  try {
    assert.equal((await validOwner.query("SELECT session_user AS login")).rows[0].login,"postgres");
  } finally { await validOwner.shutdown(); }
  const previous=process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL=privileged.href;
    const response=await handleCatalog(new Request("http://127.0.0.1/api/stats"),"stats");
    assert.equal(response.status,503);
    assert.deepEqual(await response.json(),{error:"service_unavailable",message:"service unavailable"});
  } finally {
    if(previous===undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL=previous;
  }
  await pool.query("ALTER ROLE test_web INHERIT");
  await pool.query("GRANT weight_index_app TO test_web WITH INHERIT TRUE");
  assert.equal(await probe(appUrl.split("?")[0]!),"test_web");
});
