import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { catalog, bytes, stats } from "../../../apps/web/app/registry";
import { fittingModels, storageGB } from "../../../apps/web/app/storage";
import { reviewedTexts } from "../licenses";
import { profileSigner } from "./profile-fixture";
import { buildBank } from "./bank";
import { parseRevision, saveRevision } from "./huggingface";
import { testPostgres } from "./test-postgres";

const web = resolve("../../apps/web");
const swarm = "a".repeat(64);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

test("coverage splits zero, partial and healthy counts and rejects inconsistent totals", () => {
  assert.equal(bytes("2405600000000"),"2.4 TB");
  const source = { models:16, models_preserved:1, models_at_risk:16,
    snapshots_with_zero_verified_backups:15, verified_bytes:"3476072887",
    verified_backups:1, active_seeders:0, generated_at:new Date().toISOString() };
  assert.deepEqual(stats.parse(source).counts,{all:16,critical:15,at_risk:1,healthy:0});
  assert.deepEqual(stats.parse({...source,models:0,models_preserved:0,models_at_risk:0,
    snapshots_with_zero_verified_backups:0,verified_bytes:"0",verified_backups:0}).counts,
    {all:0,critical:0,at_risk:0,healthy:0});
  for (const change of [{models_preserved:2},{models_at_risk:14},{models_at_risk:17}]) {
    assert.throws(() => stats.parse({...source,...change}));
  }
});

async function seed({ db, pool }: Awaited<ReturnType<typeof testPostgres>>, origin:string) {
  const member = profileSigner();
  async function profile(body:object) {
    const response = await fetch(member.signed(origin,body));
    assert.equal(response.status,200);
    assert.equal(response.headers.get("cache-control"),"private, no-store");
    return response.json();
  }
  let consent: {revision:string,profile_id:string}|undefined;
  const dir = await mkdtempDisposable(join(tmpdir(), "weight-index-ui-"));
  try {
    const content = Buffer.alloc(4096, 7);
    await writeFile(join(dir.path, "fixture.bin"), content);
    for (const [repo, license, copies] of [
      ["Example/Shared", "apache-2.0", 1], ["Example/Restricted", "gemma", 3],
      ["Lab/Critical", "mit", 0], ["Lab/Unpublished", "mit", 0],
    ] as const) {
      const files = [{ rfilename:"fixture.bin", size:content.length, blobId:"1".repeat(40),
        lfs:{ size:content.length, sha256:sha(content) } }];
      const more = Array.from({ length:6 }, (_,i) => ({
        rfilename:"config-" + i, size:0, blobId:createHash("sha1").update("blob 0\0").digest("hex"),
      }));
      await saveRevision(db, parseRevision({repo, originCountry:"US"}, {
        id:repo, cardData:{license}, sha:"b".repeat(40), siblings:copies ? files : [...files, ...more],
      }));
      if (!copies) continue;
      const { rows:[pin] } = await pool.query(`SELECT f.snapshot_id,f.id FROM model_files f
        JOIN model_snapshots s ON s.id=f.snapshot_id JOIN models m ON m.id=s.model_id
        WHERE m.hf_repo_id=$1`,[repo]);
      await buildBank(db, pin.snapshot_id, dir.path, 5);
      if (license === "apache-2.0") {
        await pool.query("UPDATE models SET bt_v2_infohash=$1 WHERE hf_repo_id=$2", [swarm,repo]);
      }
      for (let i=0; i<copies; i++) {
        const key: string = license==="apache-2.0"?member.key:profileSigner().key;
        await pool.query("INSERT INTO nodes(auth_method,ed25519_public_key,capacity_bytes) VALUES('ed25519',$1,4096)",[key]);
        if (key===member.key) {
          const privateState=await profile({});
          assert.equal(privateState.profile_id,null);
          consent=await profile({revision:privateState.revision,visible:true});
        }
        const issued = await pool.query<{
          proof: {file_id:string,challenge_id:string,nonce:string,offset:number,length:number}
        }>("SELECT issue_challenge($1,$2) AS proof",[key,pin.id]);
        const proof = issued.rows[0]!.proof;
        assert.equal(proof.file_id, pin.id);
        const digest = sha(Buffer.concat([Buffer.from(proof.nonce,"hex"),
          content.subarray(proof.offset, proof.offset + proof.length)]));
        const passed = await pool.query("SELECT finish_challenge($1,$2,$3,true) AS result",[key,proof.challenge_id,digest]);
        assert.equal(passed.rows[0].result,"passed");
        if (license === "apache-2.0") {
          const report = await pool.query("SELECT seeding_report($1,$2,$3) AS status",[key,pin.snapshot_id,swarm]);
          assert.equal(report.rows[0].status.reporting,true);
        }
      }
    }
    assert.ok(consent?.profile_id);
    const {revision,profile_id}=consent;
    return {profile_id,hide:()=>profile({revision,visible:false})};
  } finally { await dir.remove(); }
}

test("browser projection strips links and fails closed on hostile API fields", () => {
  const snapshot = {
    id:"b49e54e8-3c41-4acb-aba7-192a62fb196f", hf_commit_sha:"a".repeat(40),
    sealed_at:new Date().toISOString(), total_bytes:"4096", file_count:1, files_missing_sha256:0,
    verified_backup_count:1, license_type:"mit", license_name:"mit", active_seeders:1,
    bt_v2_infohash:swarm, magnet:"magnet:?xt=urn:btmh:1220"+swarm,
  };
  const entry = {
    id:"756919d2-342a-4c27-925c-a7b3388d9327", hf_repo_id:"Org/Sample", publisher:"Org",
    display_name:"Sample", risk:"at_risk", redistribution_allowed:true, license_type:"mit",
    snapshots:[snapshot],
  };
  const project = (m:unknown) => catalog.parse({models:[m],next_cursor:null}).models[0]!;
  assert.equal(project(entry).seeders,1);
  // A rounded display size, absent bank flag or an incomplete manifest must never imply a fit.
  const ready = { ...project(entry), bank_ready:true, total_bytes:"5000000000" };
  assert.deepEqual(fittingModels([
    project(entry), {...ready,files_missing_sha256:1}, {...ready,verified_backup_count:3},
    {...ready,total_bytes:"5000000001"}, {...ready,total_bytes:"9007199254740993000000"}, ready,
  ],5),[ready]);
  assert.equal(storageGB("9007199"),9007199);
  for (const bad of ["0","-1","1e5","1.5","9007200","5 GB","\n10"]) assert.equal(storageGB(bad),0);
  for (const license_type of ["bsd_2_clause","bsd_3_clause"]) {
    const license_name = license_type.replaceAll("_","-");
    assert.equal(project({...entry,license_type,snapshots:[{...snapshot,license_type,license_name}]}).seeders,1);
  }
  assert.doesNotMatch(JSON.stringify(project(entry)), /magnet|infohash|a{64}/);
  for (const altered of [
    {...entry, redistribution_allowed:false},
    {...entry, license_type:"gemma"},
    {...entry, license_type:"gemma", snapshots:[{...snapshot,license_type:"gemma",license_name:"gemma"}]},
    ...[{license_name:null},{license_name:"other"},{bt_v2_infohash:"b".repeat(64)},
      {magnet:snapshot.magnet.replace(swarm,swarm.toUpperCase())},{magnet:snapshot.magnet+"&tr=forbidden"},{magnet:"javascript:alert(1)"},{active_seeders:undefined}]
      .map(fields => ({...entry,snapshots:[{...snapshot,...fields}]})),
  ]) assert.equal(project(altered).seeders,undefined);
  // A license with terms is never treated as an open one, and must arrive marked.
  const terms = {license_type:"unknown",license_name:"kimi-k3"};
  const marked = {...entry,license_type:"unknown",snapshots:[{...snapshot,...terms,accept_license:true}]};
  assert.equal(project(marked).seeders,1);
  assert.equal(project(marked).terms,true);
  assert.equal(project(marked).eligible,false);
  assert.equal(project({...marked,snapshots:[{...snapshot,...terms}]}).seeders,undefined);
  assert.equal(project({...entry,snapshots:[{...snapshot,accept_license:true}]}).seeders,undefined);
  assert.equal(project({...marked,redistribution_allowed:false}).terms,false);
  const trackers = ["udp://tracker.example.org:6969/announce"], v1 = "c".repeat(40);
  const shared = { bt_v1_infohash:v1, piece_length:8388608, trackers,
    magnet:"magnet:?xt=urn:btih:"+v1+"&xt=urn:btmh:1220"+swarm+"&dn=Org__Sample&tr=udp%3A%2F%2Ftracker.example.org%3A6969%2Fannounce" };
  const joined = (fields:object) => project({...entry,snapshots:[{...snapshot,swarm:{...shared,...fields}}]});
  assert.equal(project(entry).shared,false);
  assert.equal(joined({}).shared,true);
  assert.equal(joined({}).folder,"Org__Sample");
  const named = "Org--Sample@"+snapshot.hf_commit_sha.slice(0,12);
  const revision = joined({name:named,magnet:shared.magnet.replace("Org__Sample",named)});
  assert.equal(revision.shared,true);
  assert.equal(revision.folder,named);
  assert.doesNotMatch(JSON.stringify(joined({})), /magnet|infohash|tracker|a{64}|c{40}/);
  for (const fields of [{magnet:shared.magnet+"&x.pe=10.0.0.1:1"},{magnet:"javascript:alert(1)"},{trackers:[]},
    {bt_v1_infohash:"d".repeat(40)},{magnet:shared.magnet.replace("Sample","Other")},
    // A name must match the link and be one of the two known forms for this exact revision.
    {name:"Org--Sample@"+snapshot.hf_commit_sha.slice(0,12)},{name:"../x",magnet:shared.magnet.replace("Org__Sample","../x")},
    {name:"Org--Sample@ffffffffffff",magnet:shared.magnet.replace("Org__Sample","Org--Sample@ffffffffffff")}]) {
    assert.equal(joined(fields).shared,false);
    assert.equal(joined(fields).seeders,undefined);
  }
  assert.throws(() => joined({trackers:["https://tracker.example.org/announce?key=1"]}));
  for (const altered of [{...entry,hf_repo_id:"Org/x;bad"},{...entry,redistribution_allowed:"true"},{...entry,snapshots:[snapshot,snapshot]},
    ...[{sealed_at:null},{id:"$(command)"},{total_bytes:"-2"}]
      .map(fields => ({...entry,snapshots:[{...snapshot,...fields}]})),
  ]) assert.throws(() => project(altered));
  assert.equal(bytes("9007199254740993000000"),"9 ZB");
});

test("production dashboard handles proof counts, keyboard, mobile, errors and live revocation",
  { timeout:120000 }, async t => {
    const pg = await testPostgres(t);
    const server = fork("test-server.mjs", [], {
      cwd:web, execArgv:[], env:{ ...process.env, NODE_ENV:"production",
        NEXT_TELEMETRY_DISABLED:"1", DATABASE_URL:pg.appUrl },
    });
    try {
      const startup = new AbortController();
      const signal = AbortSignal.any([startup.signal,AbortSignal.timeout(30000)]);
      const [port] = await Promise.race([once(server,"message",{signal}),
        once(server,"exit",{signal}).then(() => { throw new Error("Test app failed to start"); })])
        .finally(() => startup.abort());
      assert.ok(Number.isInteger(port) && port>0);
      const origin = "http://127.0.0.1:" + port;
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ permissions:["clipboard-read","clipboard-write"] });
        page.setDefaultTimeout(10000);
        const problems: string[] = [];
        page.on("pageerror", e => problems.push(e.name));
        page.on("request", r => {
          if (new URL(r.url()).origin !== origin || r.method() !== "GET") problems.push("unexpected request");
        });
        const button = (name:string) => page.getByRole("button",{name,exact:true});
        const model = (name:string) => page.getByRole("link",{name,exact:true});
        const dialog = page.getByRole("dialog");
        async function capture(name: string) {
          if (process.env.UI_CAPTURE === "1") await page.screenshot({path:join(web,`.next/${name}.png`)});
        }
        const text = (value:string) => page.getByText(value,{exact:true}).waitFor();
        // Activity lives behind How it works.
        const activity = async () => { await button("How it works").click(); await dialog.locator(".more summary").click(); await button("Recent activity").click(); };
        const list = async () => { await page.goto(origin); await model("Shared, Example/Shared").waitFor(); };
        // Verification-only models go straight to the local verification steps.
        async function details(repo:string) {
          await page.goto(origin+"/models/"+repo);
          await page.locator(".keep .action").waitFor();
          if (await button("Verify my copy").count()) {
            await button("Verify my copy").click();
          } else {
            await page.locator(".keep .action").click();
            await button("All steps and files").click();
          }
          await dialog.locator("#panel-title").waitFor();
        }
        const lock = await pg.pool.connect();
        try {
          await lock.query("BEGIN");
          await lock.query("LOCK TABLE models IN ACCESS EXCLUSIVE MODE");
          await page.goto(origin);
          await text("Loading models...");
        } finally { await lock.query("ROLLBACK"); lock.release(); }
        await page.getByText("No models yet").waitFor();
        assert.equal(await page.title(),"Modelkeep");
        // The home page has one main button, and it starts the path to keeping a model.
        assert.equal(await page.locator("main .action").count(),1);
        assert.equal(await model("Find a model to keep").getAttribute("href"),"/contribute");
        assert.equal(await page.locator(".brand").innerText(),"Modelkeep");
        assert.equal(await page.getByLabel("Sort models").inputValue(),"copies");
        t.diagnostic("Loaded empty registry");
        await pg.pool.query("REVOKE SELECT ON models FROM weight_index_app");
        await page.reload();
        await page.getByText("Could not load the models.").waitFor();
        await pg.pool.query("GRANT SELECT ON models TO weight_index_app");
        const contributor=await seed(pg,origin);
        await button("Try again").click();
        await model("Shared, Example/Shared").waitFor();
        assert.equal(await page.locator("main footer, main .network, main .registry-links").count(),0);
        assert.deepEqual((await page.locator("tbody .actions").allTextContents()).sort(),
          ["Has 3 copies","Needs 2 copies","Needs 3 copies","Needs 3 copies"]);
        await text("4 models \u00b7 2 backed up");
        assert.deepEqual(await page.locator("thead th").allTextContents(),["Model","Size","Copies"]);
        assert.equal(await page.getByRole("columnheader",{name:"Copies"}).isVisible(),true);
        assert.equal(await page.locator("tbody tr").filter({hasText:"Shared"}).locator(".size-cell").innerText(),"4.1 KB");
        assert.equal(await page.locator("tbody tr").filter({hasText:"Shared"}).locator(".identity .min-w-0 > span").innerText(),"Example");
        await model("Shared, Example/Shared").waitFor();
        assert.equal(await page.locator("tbody tr").count(),4);
        if (process.env.UI_CAPTURE === "1") await page.screenshot({path:join(web,".next/desktop.png")});
        const focused = async (name:string) => assert.ok(await button(name).evaluate(el => el === document.activeElement),name);
        const search = page.getByRole("textbox",{name:"Search models"});
        await page.keyboard.press("/");
        assert.ok(await search.evaluate(el => el === document.activeElement));
        await page.keyboard.type("Example/");
        assert.equal(await search.inputValue(),"Example/");
        await button("Clear search").click();
        assert.ok(await search.evaluate(el => el === document.activeElement));
        await activity();
        assert.ok(await dialog.locator("#panel-title").evaluate(el => el === document.activeElement));
        await text("4 verified backups");
        assert.deepEqual(await dialog.locator(".network li").allTextContents(),
          ["4 verified backups","16.4 KB verified storage","1 active seeder"]);
        await dialog.getByText(/Last sync/).waitFor();
        await page.keyboard.press("/");
        assert.ok(await dialog.locator("#panel-title").evaluate(el => el === document.activeElement));
        assert.equal(await search.inputValue(),"");
        const handle = "Contributor " + contributor.profile_id.slice(0,13);
        await button(handle).waitFor();
        await capture("activity-totals");
        assert.equal(await dialog.locator("li.event").count(),1);
        assert.doesNotMatch(await dialog.innerText(),/Restricted|nonce|node_id|ed25519/);
        await button(handle).click();
        assert.equal(await dialog.locator(".network").count(),0);
        await text(contributor.profile_id);
        await dialog.getByText("Example/Shared",{exact:true}).waitFor();
        const pendingRefresh=await pg.pool.connect();
        try {
          await pendingRefresh.query("BEGIN");
          await pendingRefresh.query("LOCK TABLE profile_settings IN ACCESS EXCLUSIVE MODE");
          await button("Refresh activity").click();
          await dialog.locator("button[aria-disabled=true]").waitFor();
          assert.ok((await dialog.innerText()).includes(contributor.profile_id));
          assert.equal(await dialog.getByRole("status").count(),0);
        } finally { await pendingRefresh.query("ROLLBACK"); pendingRefresh.release(); }
        await dialog.locator("button[aria-disabled=false]").waitFor();
        assert.equal((await contributor.hide()).profile_id,null);
        await page.getByText("No public proofs to show.").waitFor({timeout:42000});
        assert.ok(!(await dialog.innerText()).includes(contributor.profile_id));
        await button("All activity").click();
        await text("No public proofs to show.");
        await button("Close").click();
        const contribute = async () => {
          await button("How it works").click();
          await dialog.getByRole("link",{name:"Find a model to keep",exact:true}).click();
        };
        await contribute();
        await page.waitForURL(origin+"/contribute");
        await model("Shared, Example/Shared").waitFor();
        const space = page.getByLabel("Available space",{exact:true});
        assert.equal(await space.inputValue(),"20");
        assert.deepEqual(await page.locator("tbody a.open").allTextContents(),["Shared"]);
        for (const bad of ["0","-1","1.5","1e5","9007200"]) {
          await space.fill(bad);
          await page.locator(".storage").getByRole("alert").waitFor();
          assert.equal(await page.locator("tbody tr").count(),0);
        }
        await button("40 GB").click();
        assert.equal(await space.inputValue(),"40");
        await page.getByRole("slider").press("Home");
        assert.equal(await space.inputValue(),"5");
        await page.getByRole("slider").press("ArrowRight");
        assert.equal(await space.inputValue(),"6");
        await space.fill("75");
        await capture("storage");
        await model("Shared, Example/Shared").click();
        await page.waitForURL(origin+"/models/Example/Shared#space=75");
        await button("Keep a copy").click();
        assert.equal(await dialog.getByLabel(/Space to offer/).inputValue(),"75");
        await button("Close").click();
        await model("Matching models").click();
        await model("Shared, Example/Shared").waitFor();
        assert.equal(await space.inputValue(),"75");
        await model("All models").click();
        await model("Shared, Example/Shared").waitFor();
        const sort = page.getByLabel("Sort models");
        await sort.selectOption("most");
        assert.deepEqual((await page.locator("tbody tr .identity a.open").allTextContents()).slice(0,2),["Restricted","Shared"]);
        await search.focus();
        await page.keyboard.press("Tab");
        assert.ok(await sort.evaluate(el => el === document.activeElement));
        await page.keyboard.press("Tab");
        assert.ok(await model("Restricted, Example/Restricted").evaluate(el => el === document.activeElement));
        await page.keyboard.press("Tab");
        assert.ok(await model("Shared, Example/Shared").evaluate(el => el === document.activeElement));
        // Tapping a model opens its page, not a dialog.
        await page.keyboard.press("Enter");
        await page.waitForURL(/\/models\/Example\/Shared$/);
        await button("Keep a copy").waitFor();
        assert.equal(await page.locator(".line").innerText(),"Example \u00b7 4.1 KB \u00b7 Apache 2.0");
        assert.equal(await page.locator(".why").innerText(),"Only 1 copy is kept here. It needs 2 more to be safer.");
        assert.equal(await page.locator(".need").innerText(),"Free. Uses 4.1 KB on your drive.");
        await button("View file details").click();
        await dialog.getByRole("link",{name:"Download fixture.bin"}).waitFor();
        await button("Close").click();
        await button("Keep a copy").click();
        await dialog.waitFor();
        assert.equal(await dialog.locator("#panel-title").textContent(),"Keep a copy");
        // One install command at a time, with a switch for the other system.
        await button("Windows").click();
        await button("Copy PowerShell installer").click();
        assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),"irm "+origin+"/install.ps1 | iex");
        assert.equal(await button("Copy shell installer").count(),0);
        await button("Mac or Linux").click();
        await button("Copy shell installer").click();
        assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),"curl -fsSL "+origin+"/install.sh | sh");
        await button("Copy keep command").click();
        assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),"weight-index use Example/Shared --registry "+origin);
        for (const bad of ["0","1e5"]) {
          await dialog.getByLabel(/Space to offer/).fill(bad);
          assert.equal(await button("Copy setup commands").count(),0);
        }
        await dialog.getByLabel(/Space to offer/).fill("75");
        await button("Copy setup commands").click();
        assert.equal((await page.evaluate(()=>navigator.clipboard.readText())).replaceAll("\r\n","\n"),
          "weight-index init\nweight-index register --registry "+origin+" --bytes 75000000000");
        assert.doesNotMatch(await dialog.innerText(),/will not count yet/);
        assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
        await capture("keep");
        await button("All steps and files").click();
        await dialog.getByText("Verify your copy").waitFor();
        const checksum = sha(Buffer.alloc(4096,7));
        const file = dialog.locator(".manifest summary").first();
        await file.waitFor();
        assert.equal(await dialog.locator("code:visible").count(),4);
        await capture("details");
        assert.ok(await dialog.locator("#panel-title").evaluate(el => el === document.activeElement));
        await page.keyboard.press("Tab");
        await focused("Copy pull command");
        await page.keyboard.press("Enter");
        assert.match(await page.evaluate(()=>navigator.clipboard.readText()),/^weight-index pull Example\/Shared --registry .* --out /);
        await button("Copy download command").focus();
        await page.keyboard.press("Enter");
        const download = await page.evaluate(() => navigator.clipboard.readText());
        assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)));
        await capture("verify");
        for (const bad of ["0","1e5"]) {
          await dialog.getByLabel(/Available space/).fill(bad);
          assert.equal(await button("Copy verification commands").count(),0);
        }
        await dialog.getByLabel(/Available space/).fill("75");
        await button("Copy verification commands").click();
        const command = await page.evaluate(() => navigator.clipboard.readText());
        await dialog.getByText("Revision details").click();
        await button("Copy snapshot ID").click();
        const id = await page.evaluate(() => navigator.clipboard.readText());
        assert.match(id,/^[a-f0-9-]{36}$/);
        assert.equal(download,"hf download Example/Shared --revision "+"b".repeat(40)+" --local-dir ./model-"+id);
        assert.equal(command.replaceAll("\r\n","\n"),["weight-index init","weight-index register --registry "+origin+" --bytes 75000000000",
          "weight-index verify --registry "+origin+" --snapshot "+id+" --root ./model-"+id].join("\n"));
        await file.focus();
        await page.keyboard.press("Enter");
        await text(checksum);
        assert.equal(await dialog.locator(".manifest li details").textContent(), "fixture.bin (4.1 KB)" + checksum);
        assert.equal(await dialog.getByRole("link",{name:"Download file",exact:true}).getAttribute("href"),
          "https://huggingface.co/Example/Shared/resolve/"+"b".repeat(40)+"/fixture.bin?download=true");
        await button("Copy SHA-256").click();
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()),checksum);
        await button("Copy magnet").click();
        await text("Magnet copied");
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "magnet:?xt=urn:btmh:1220"+swarm);
        await page.evaluate(() => navigator.clipboard.writeText("untouched"));
        await pg.pool.query("REVOKE SELECT ON models FROM weight_index_app");
        await button("Copy magnet").click();
        await text("Could not copy. Check permission and try again.");
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()),"untouched");
        await pg.pool.query("GRANT SELECT ON models TO weight_index_app");
        await pg.pool.query("UPDATE models SET redistribution_allowed=false WHERE hf_repo_id='Example/Shared'");
        await button("Copy magnet").click();
        await text("No BitTorrent magnet available.");
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()),"untouched");
        assert.equal(await button("Copy magnet").count(),0);
        assert.doesNotMatch(await page.content(),/magnet:\?|bt_v2_infohash|expected_digest|ed25519_public_key/);
        await page.keyboard.press("Escape");
        await dialog.waitFor({state:"detached"});
        assert.ok(await button("Keep a copy").evaluate(el => document.activeElement === el));
        await details("Example/Restricted");
        await text("Verification only. Direct mirrors disabled by model license.");
        assert.equal(await button("Copy pull command").count(),0);
        assert.equal(await button("Copy magnet").count(),0);
        await button("Close").click();
        await details("Lab/Unpublished");
        assert.equal(await button("Copy magnet").count(),0);
        await text("Waiting for 6 trusted checksums.");
        assert.equal(await button("Copy verification commands").count(),0);
        await button("Next files").waitFor();
        await pg.pool.query("REVOKE SELECT ON model_files FROM weight_index_app");
        await button("Next files").focus();
        await page.keyboard.press("Enter");
        await page.getByText("Manifest unavailable.").waitFor();
        assert.ok(await dialog.locator("#files").evaluate(el => el===document.activeElement));
        await pg.pool.query("GRANT SELECT ON model_files TO weight_index_app");
        await button("Retry").click();
        await text("Page 2");
        assert.ok(await dialog.locator("#files").evaluate(el => el===document.activeElement));
        assert.equal(await dialog.locator("li").count(),2);
        await button("Close").click();
        await list();
        await page.setViewportSize({width:320,height:800});
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await capture("finder-320");
        await details("Example/Shared");
        await dialog.getByText("Revision details").click();
        await button("Copy repository").click();
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()),"Example/Shared");
        await page.evaluate(() => navigator.clipboard.writeText("untouched"));
        await page.setViewportSize({width:1280,height:720});
        await button("Close").click();
        await list();
        await search.fill("bad input");
        await text("Use a publisher or model name without spaces.");
        await search.fill("notfound");
        await page.getByText("No matching models").waitFor();
        assert.equal(await page.locator(".empty a").getAttribute("href"),"/submit");
        await button("Clear search").click();
        await search.fill("restricted");
        await model("Restricted, Example/Restricted").waitFor();
        await model("Unpublished, Lab/Unpublished").waitFor({state:"detached"});
        assert.equal(await page.locator("tbody tr").count(),1);
        await button("Clear search").click();
        await model("Unpublished, Lab/Unpublished").waitFor();
        for (const width of [390,320]) {
          await page.setViewportSize({width,height:800});
          const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
          assert.ok(await fits());
          const bounds = await page.locator("tbody tr, .summary, .find, .search, .order, .intro, h1").evaluateAll(items =>
            items.map(el => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth));
          assert.equal(bounds.length,10);
          assert.ok(bounds.every(Boolean));
          if (process.env.UI_CAPTURE === "1") await page.screenshot({path:join(web,`.next/mobile-${width}.png`),fullPage:true});
          await button("How it works").click();
          assert.deepEqual(await dialog.locator(".steps strong").allTextContents(),
            ["Pick a model","Keep it on your drive","We check your copy"]);
          assert.equal(await dialog.locator(".guide-links").isVisible(),false);
          await capture("guide-"+width);
          await dialog.locator(".more summary").click();
          assert.deepEqual(await dialog.locator(".guide-links a").evaluateAll(links => links.map(link => link.getAttribute("href"))),
            ["/submit","/catalog.jsonl","/agent-setup.txt","/takedown"]);
          assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
          await button("Close").click();
          await activity();
          await dialog.getByText(/Last sync/).waitFor();
          await dialog.getByText("No public proofs to show.").waitFor();
          assert.ok(await dialog.locator(".activity-tools").evaluate(el => el.scrollWidth <= el.clientWidth));
          await capture("activity-"+width);
          await button("Close").click();
          await contribute();
          await model("Shared, Example/Shared").waitFor();
          assert.equal(await page.locator("tbody tr").count(),1);
          await capture("storage-"+width);
          assert.ok(await fits());
          await button("Set up the CLI").click();
          await dialog.waitFor();
          await capture("setup-"+width);
          assert.ok((await dialog.innerText()).includes("register --registry "+origin+" --bytes"));
          assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
          await button("Close").click();
          await details("Example/Shared");
          await text("Verification only. Direct mirrors disabled by model license.");
          await capture("details-"+width);
          assert.equal(await dialog.locator(".segments").evaluate(el => el.getBoundingClientRect().width),28);
          assert.equal(await button("Copy download command").count(),0);
          await button("Copy verification commands").waitFor();
          assert.ok(await dialog.locator(".panel-body").evaluate(el => el.scrollWidth <= el.clientWidth));
          await button("Copy commit").waitFor();
          await file.click();
          await text(checksum);
          assert.ok(await dialog.locator(".panel-body").evaluate(el => el.scrollWidth <= el.clientWidth));
          assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
          await button("Close").click();
          await list();
        }
        // Restore policy, then replace the pin while its dialog is open.
        await pg.pool.query("UPDATE models SET redistribution_allowed=true WHERE hf_repo_id='Example/Shared'");
        await pg.pool.query("UPDATE models SET bt_v2_infohash=$1 WHERE hf_repo_id='Example/Shared'",[swarm]);
        await details("Example/Shared");
        await file.click();
        await text(checksum);
        const repo = "Example/Shared";
        await saveRevision(pg.db,parseRevision({repo,originCountry:"US"}, {
          id:repo,sha:"c".repeat(40),cardData:{license:"mit"},
          siblings:[{rfilename:"file",size:1,blobId:"d".repeat(40),lfs:{size:1,sha256:sha(Buffer.from("x"))}}],
        }));
        await button("Copy magnet").click();
        await text("No BitTorrent magnet available.");
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()),"untouched");
        await button("Close").click();
        // Reopened without a reload, the page still holds the replaced pin.
        await button("Keep a copy").click();
        await button("All steps and files").click();
        await page.getByText("Manifest unavailable.").waitFor();
        await button("Close").click();
        await list();
        await activity();
        await text("3 verified backups");
        await button("Close").click();
        await details("Example/Shared");
        await dialog.getByText("Revision details").click();
        await text("c".repeat(40));
        await file.click();
        await text(sha(Buffer.from("x")));
        assert.equal(await button("Copy magnet").count(),0);
        await button("Close").click();
        await list();
        // A model people already share leads with Download and Share.
        await pg.pool.query("UPDATE models SET bt_v2_infohash=$1 WHERE hf_repo_id='Example/Shared'",[swarm]);
        await pg.pool.query(`UPDATE models SET bt_v1_infohash=$1,bt_piece_length=8388608,
          bt_trackers='{udp://tracker.example.org:6969/announce}' WHERE hf_repo_id='Example/Shared'`,["c".repeat(40)]);
        await page.goto(origin+"/models/Example/Shared");
        await page.getByText("We could not check how many are sharing right now.").waitFor();
        assert.deepEqual(await page.locator(".keep button").allTextContents(),["Download","Share"]);
        for (const [people,shown] of [[0,"Nobody is sharing this right now."],[7,"7 sharing now."]] as const) {
          await page.route("**/api/sharing?*",route => route.fulfill({json:{sharing:people,checked_at:new Date().toISOString(),
            snapshot_id:new URL(route.request().url()).searchParams.get("snapshot_id")}}));
          await page.reload();
          await page.getByText(shown).waitFor();
          await page.unroute("**/api/sharing?*");
        }
        await button("Download").click();
        await text("Other people, a public tracker and a public lookup network can see your IP address.");
        const link = "magnet:?xt=urn:btih:"+"c".repeat(40)+"&xt=urn:btmh:1220"+swarm+
          "&dn=Example__Shared&tr=udp%3A%2F%2Ftracker.example.org%3A6969%2Fannounce";
        assert.equal(await button("Open in torrent app").count(),1);
        await text("The app also shares the model until you remove it there.");
        await button("Copy link").click();
        await text("Link copied");
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()),link);
        await dialog.getByText("Get it from Hugging Face instead").click();
        await button("Copy download command").click();
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()),"weight-index pull Example/Shared --registry "+origin);
        await button("Pick single files").click();
        await dialog.getByRole("heading",{name:"Files"}).waitFor();
        await button("Close").click();
        await button("Share").click();
        await page.getByText("Nothing is shared until you open the link.").waitFor();
        await text("Other people, a public tracker and a public lookup network can see your IP address.");
        await dialog.getByText("Example__Shared",{exact:true}).waitFor();
        await page.evaluate(() => navigator.clipboard.writeText("untouched"));
        await button("Copy link").click();
        await text("Link copied");
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()),link);
        // The released tool cannot share yet, so the page must not offer that command.
        assert.equal(await dialog.getByText(/weight-index share|--torrent/).count(),0);
        for (const width of [390,320]) {
          await page.setViewportSize({width,height:800});
          assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        }
        await page.setViewportSize({width:1280,height:720});
        await button("Close").click();
        await button("1 of 3").or(button("0 of 3")).click();
        await dialog.getByRole("heading",{name:"Keep a copy"}).waitFor();
        await button("Close").click();
        // Losing permission removes the buttons and the link.
        await button("Download").click();
        await pg.pool.query("UPDATE models SET redistribution_allowed=false WHERE hf_repo_id='Example/Shared'");
        await button("Copy link").click();
        await text("No BitTorrent magnet available.");
        await button("Close").click();
        await page.reload();
        await button("Setup details").waitFor();
        assert.equal(await button("Share").count(),0);
        await list();
        for (let i=0; i<7; i++) {
          const repo = "Page/Model-" + i;
          const content = Buffer.alloc(2+i,7);
          await saveRevision(pg.db,parseRevision({repo,originCountry:"US"}, {
            id:repo,sha:"e".repeat(40),siblings:[{rfilename:"file",size:content.length,blobId:"d".repeat(40),
              lfs:{size:content.length,sha256:sha(content)}}],
          }));
        }
        await page.reload();
        await button("Next").waitFor();
        assert.ok(await button("Previous").isDisabled());
        assert.equal(await page.locator(".model-pages span[aria-live]").textContent(),"Page 1 of 2");
        const rows = page.locator("tbody tr .identity a.open");
        const first = await rows.allTextContents();
        assert.equal(first.length,10);
        await rows.last().focus();
        await page.keyboard.press("Tab");
        assert.equal(await page.locator("tbody tr").last().getByRole("link").count(),1);
        await focused("Next");
        await page.keyboard.press("Enter");
        await page.locator("tbody tr").first().waitFor();
        assert.equal(await rows.count(),1);
        assert.ok(await button("Next").isDisabled());
        assert.equal(await page.locator(".model-pages span[aria-live]").textContent(),"Page 2 of 2");
        assert.ok(await page.locator("#registry").evaluate(el => el===document.activeElement));
        assert.equal(new Set([...first,...await rows.allTextContents()]).size,11);
        await button("Previous").click();
        await button("Next").waitFor();
        await page.locator("tbody tr").nth(9).waitFor();
        assert.deepEqual(await rows.allTextContents(),first);
        await sort.selectOption("smallest");
        assert.equal(await rows.first().textContent(),"Shared");
        assert.deepEqual((await rows.allTextContents()).slice(1,8),Array.from({length:7},(_,i)=>"Model-"+i));
        await sort.selectOption("largest");
        assert.equal(await page.locator("th[aria-sort=descending]").count(),1);
        await button("Next").click();
        assert.deepEqual(await rows.allTextContents(),["Shared"]);
        await sort.selectOption("copies");
        assert.equal(await rows.count(),10);
        assert.ok(!(await rows.allTextContents()).includes("Restricted"));
        await sort.selectOption("most");
        assert.equal(await rows.first().textContent(),"Restricted");
        await page.locator("tbody tr").first().click({position:{x:16,y:16}});
        await page.waitForURL(/\/models\/Example\/Restricted$/);
        assert.equal(await page.locator("h1").textContent(),"Restricted");
        await list();
        // Synthetic sizes make the ten logo cases sort together. Only the one-byte fixture has a trusted digest.
        const samples = [
          ["deepseek-ai/DeepSeek-V3-Base","deepseek-color", 670, "deepseek"],
          ["Qwen/Qwen2.5-72B","qwen-color", 144, "qwen"],
          ["meta-llama/Llama-3.1-70B","meta-color", 140, "llama3.1"],
          ["mistralai/Mixtral-8x22B-v0.1","mistral-color", 281, "apache-2.0"],
          ["google/gemma-2-27b","gemma-color", 54, "gemma"],
          ["LiquidAI/LFM3-1.7B","liquid", 3.4, "lfm1.0"],
          ["mistralai/Mistral-7B-v0.3","mistral-color", 14, "apache-2.0"],
          ["meta-llama/Llama-3.2-3B","meta-color", 6, "llama3.2"],
          ["Qwen/Qwen2.5-7B","qwen-color", 15, "apache-2.0"],
          ["deepseek-ai/DeepSeek-V2-Lite","deepseek-color", 32, "deepseek"],
          ["google-other/Other",null,0,"apache-2.0"],
        ] as const;
        for (const [repo,,size,license] of samples) {
          await saveRevision(pg.db,parseRevision({repo,originCountry:"US"}, {
            id:repo,sha:"f".repeat(40),cardData:{license},siblings:[
              {rfilename:"file",size:1,blobId:"e".repeat(40),lfs:{size:1,sha256:sha(Buffer.from("x"))}},
              {rfilename:"fixture",size:size*1_000_000_000,blobId:"d".repeat(40)},
            ],
          }));
        }
        await search.fill("google");
        await model("Other, google-other/Other").waitFor();
        assert.equal(await page.locator("tbody tr").count(),2);
        assert.equal(await page.locator("tr").filter({hasText:"google-other"}).locator(".avatar img").count(),0);
        assert.equal(await page.locator("tr").filter({hasText:"gemma-2-27b"}).locator(".avatar img").count(),1);
        await search.fill("Mixtral");
        await model("Mixtral-8x22B-v0.1, mistralai/Mixtral-8x22B-v0.1").waitFor();
        await search.fill("");
        await page.reload();
        await button("Next").waitFor();
        await sort.selectOption("largest");
        for (const [repo,logo] of samples) {
          if (!logo) continue;
          const row = page.getByRole("row").filter({has:model(repo.split("/")[1] + ", " + repo)});
          const image = row.locator(".avatar img");
          assert.equal(await image.getAttribute("src"), "/logos/" + logo + ".svg");
          await image.evaluate(async el => { await (el as HTMLImageElement).decode(); });
        }
        await sort.evaluate(el => (el as HTMLElement).blur());
        for (const width of [320,390,768,791,961,1151,1440]) {
          await page.setViewportSize({width,height:850});
          if (process.env.UI_CAPTURE === "1" && [320,390,768,1440].includes(width)) {
            await page.evaluate(() => window.scrollTo(0,0));
            await page.screenshot({path:join(web,`.next/registry-${width}.png`)});
            await page.evaluate(() => window.scrollTo(0,document.body.scrollHeight));
            await capture("list-end-"+width);
          }
          assert.ok(await page.locator(".summary").evaluate(el => el.getBoundingClientRect().height < 50),`One row at ${width}px`);
          assert.equal(await page.locator(".find").evaluate(el => el.getBoundingClientRect().height < 60),width>700,`Sort beside search at ${width}px`);
          assert.deepEqual(await page.locator(".top .wrap, .find, .summary, .model-pages, .search, tbody tr, .identity").evaluateAll(
            els => els.filter(el => el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > innerWidth)
              .map(el => el.className)),[],`Overflow at ${width}px`);
        }
        for (const width of [1440,390,320]) {
          await page.setViewportSize({width,height:850});
          await details("LiquidAI/LFM3-1.7B");
          await file.waitFor();
          await dialog.locator(".avatar img").evaluate(el => (el as HTMLImageElement).decode());
          assert.equal(await dialog.locator(".avatar img").getAttribute("src"),"/logos/liquid.svg");
          await text("Waiting for 1 trusted checksum.");
          await capture("liquid-"+width);
          assert.ok(await dialog.locator(".panel-body").evaluate(el => el.scrollWidth <= el.clientWidth));
          await button("Close").click();
        }
        // Same-family variants have distinct rows and remain discoverable on the model page.
        const variant = "Qwen/Qwen2.5-72B-Instruct";
        await saveRevision(pg.db,parseRevision({repo:variant,originCountry:"US"}, {
          id:variant,sha:"f".repeat(40),cardData:{license:"apache-2.0"},
          siblings:[{rfilename:"file",size:1,blobId:"e".repeat(40),lfs:{size:1,sha256:sha(Buffer.from("x"))}}],
        }));
        await page.goto(origin+"/?q=Qwen2.5-72B");
        await model("Qwen2.5-72B-Instruct, "+variant).waitFor();
        await model("Qwen2.5-72B, Qwen/Qwen2.5-72B").waitFor();
        assert.equal(await rows.count(),2);
        const cell = page.getByRole("row").filter({has:model("Qwen2.5-72B, Qwen/Qwen2.5-72B")}).locator(".actions");
        const bounds = await cell.boundingBox();
        assert.ok(bounds);
        await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        await page.locator(".files li").first().waitFor();
        assert.equal(await page.locator(".variants a").getAttribute("href"),"/models/"+variant);
        assert.equal(await page.locator("h1").textContent(),"Qwen2.5-72B");
        assert.match(await page.locator(".line").innerText(),/^Qwen \u00b7 144 GB \u00b7 Qwen license$/);
        assert.equal(await page.locator(".why").innerText(),"No one has kept a copy here yet. If the original goes offline, it could be lost.");
        await text("New copies cannot be checked right now.");
        assert.equal(await button("Keep a copy").count(),0);
        assert.deepEqual(await page.locator(".facts dt").allTextContents(),["Version","Added","Checksums"]);
        assert.ok((await page.locator(".files li").count())<=3);
        // Setup stays available, but no use command is offered while checks are pending.
        await button("Setup details").click();
        assert.equal(await button("Copy keep command").count(),0);
        assert.equal(await dialog.locator("#panel-title").textContent(),"Keep a copy");
        await dialog.getByText(/will not count yet/).waitFor();
        await button("All steps and files").click();
        await dialog.getByText("Verify your copy").waitFor();
        await button("Close").click();
        for (const width of [1440,390,320]) {
          await page.setViewportSize({width,height:850});
          await capture("model-page-"+width);
          assert.ok(await page.locator(".keep .action").evaluate(el => {
            const box = el.getBoundingClientRect();
            return Math.abs(box.left + box.width / 2 - document.documentElement.clientWidth / 2) < 1;
          }),`Button centered at ${width}px`);
          assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`Overflow at ${width}px`);
        }
        // Show all lists only the revision's files, each with its checksum and download.
        await page.goto(origin+"/models/Lab/Unpublished");
        await button("View all 7 files").click();
        await dialog.waitFor();
        assert.equal(await dialog.locator("#panel-title").textContent(),"Files");
        await dialog.locator(".file-list li").first().waitFor();
        assert.equal(await dialog.locator(".file-list li").count(),7);
        assert.deepEqual(await dialog.locator(".file-list bdi").allTextContents(),
          [...Array.from({length:6},(_,i)=>"config-"+i),"fixture.bin"]);
        assert.equal(await dialog.getByText("Pending",{exact:true}).count(),6);
        assert.equal(await dialog.locator(".file-pages").count(),0);
        assert.doesNotMatch(await dialog.innerText(),/weight-index|Verify your copy/);
        await button("Copy SHA-256 of fixture.bin").click();
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()),checksum);
        assert.equal(await dialog.getByRole("link",{name:"Download fixture.bin",exact:true}).getAttribute("href"),
          "https://huggingface.co/Lab/Unpublished/resolve/"+"b".repeat(40)+"/fixture.bin?download=true");
        for (const width of [1440,390,320]) {
          await page.setViewportSize({width,height:850});
          await capture("files-"+width);
          assert.ok(await dialog.locator(".panel-body").evaluate(el => el.scrollWidth <= el.clientWidth),`Files overflow at ${width}px`);
        }
        await button("Close").click();
        // A shared search link fills the search box.
        await page.goto(origin+"/?q=Qwen");
        await model("Qwen2.5-72B, Qwen/Qwen2.5-72B").waitFor();
        assert.equal(await search.inputValue(),"Qwen");
        // A model with license terms asks for agreement on the button itself.
        const kimi = reviewedTexts.find(text => text.license==="kimi-k3")!;
        const licensed = "Example/Kimi-K3";
        await saveRevision(pg.db,parseRevision({repo:licensed,originCountry:"CN"}, {
          id:licensed,sha:"b".repeat(40),cardData:{license:"other",license_name:"kimi-k3"},tags:["license:other"],
          siblings:[{rfilename:"LICENSE",size:3065,blobId:kimi.gitBlobSha1},
            {rfilename:"model.safetensors",size:1,blobId:"e".repeat(40),lfs:{size:1,sha256:sha(Buffer.from("x"))}}],
        }));
        await pg.pool.query("UPDATE models SET bt_v2_infohash=$1 WHERE hf_repo_id=$2",[swarm,licensed]);
        await pg.pool.query(`UPDATE models SET bt_v1_infohash=$1,bt_piece_length=8388608,
          bt_trackers='{udp://tracker.example.org:6969/announce}' WHERE hf_repo_id=$2`,["c".repeat(40),licensed]);
        await page.setViewportSize({width:1280,height:800});
        await page.goto(origin+"/models/"+licensed);
        await button("Download").click();
        // Without a trusted checksum for the license text there is nothing to agree to, so no link.
        await text("Could not load the license. Close this and try again.");
        assert.equal(await dialog.getByRole("button",{name:/Agree|torrent app|link/}).count(),0);
        await button("Close").click();
        await pg.pool.query(`INSERT INTO file_checksums(file_id,sha256)
          SELECT f.id,$1 FROM model_files f JOIN model_snapshots s ON s.id=f.snapshot_id JOIN models m ON m.id=s.model_id
          WHERE m.hf_repo_id=$2 AND f.path='LICENSE'`,[kimi.sha256,licensed]);
        await button("Download").click();
        await text("Kimi K3 License");
        for (const limit of kimi.limits) await text(limit);
        assert.equal(await button("Agree and download").count(),1);
        assert.equal(await button("Open in torrent app").count(),0);
        assert.equal(await dialog.getByText(/weight-index|Hugging Face/).count(),0);
        const full = dialog.getByRole("link",{name:"Read the full license"});
        const copied = await page.request.get(origin+await full.getAttribute("href"));
        assert.equal(sha(await copied.body()),kimi.sha256);
        await button("Agree and copy link").click();
        await text("Link copied");
        assert.match(await page.evaluate(() => navigator.clipboard.readText()),/^magnet:\?xt=urn:btih:c{40}&/);
        for (const width of [1280,390,320]) {
          await page.setViewportSize({width,height:850});
          await capture("terms-"+width);
          assert.ok(await dialog.locator(".panel-body").evaluate(el => el.scrollWidth <= el.clientWidth),`Terms overflow at ${width}px`);
        }
        await button("Close").click();
        await button("Share").click();
        await button("Agree and share").waitFor();
        await capture("terms-share");
        await button("Close").click();
        await page.getByRole("link",{name:"Request a removal"}).click();
        await page.waitForURL(origin+"/takedown");
        for (const width of [320,390,1280]) {
          await page.setViewportSize({width,height:850});
          await capture("takedown-"+width);
          assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`Takedown overflow at ${width}px`);
        }
        assert.equal(await page.getByRole("link",{name:"Start a request"}).getAttribute("href"),
          "https://github.com/LaytonGott/weight-index/issues/new?template=takedown.yml");
        assert.deepEqual(problems,[]);
        const form=await browser.newPage();
        form.setDefaultTimeout(10000);
        await form.goto(origin+"/submit");
        await form.getByLabel("Hugging Face URL").fill("https://huggingface.co/Qwen/Qwen2.5-72B");
        await form.getByRole("button",{name:"Add model"}).click();
        await form.getByText("This model is in the list.",{exact:false}).waitFor();
        await form.close();
      } finally { await browser.close(); }
    } finally {
      if (server.connected) server.disconnect();
      if (server.exitCode === null && server.signalCode === null) await once(server,"exit");
    }
  });
