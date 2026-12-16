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
        const dialog = page.getByRole("dialog");
        async function capture(name: string) {
          if (process.env.UI_CAPTURE === "1") await page.screenshot({path:join(web,`.next/${name}.png`)});
        }
        const text = (value:string) => page.getByText(value,{exact:true}).waitFor();
        const lock = await pg.pool.connect();
        try {
          await lock.query("BEGIN");
          await lock.query("LOCK TABLE models IN ACCESS EXCLUSIVE MODE");
          await page.goto(origin);
          await text("Loading models...");
        } finally { await lock.query("ROLLBACK"); lock.release(); }
        await page.getByText("No models yet").waitFor();
        assert.equal(await button("Find & Run").getAttribute("aria-pressed"),"true");
        await button("Preserve Storage").click();
        await button("Find models to preserve").click();
        await button("Show all models").click();
        await page.getByText("No models yet").waitFor();
        t.diagnostic("Loaded empty registry");
        await pg.pool.query("REVOKE SELECT ON models FROM weight_index_app");
        await page.getByRole("button",{name:/Refresh registry/}).click();
        await page.getByText("Could not load the registry.").waitFor();
        await page.getByText("Statistics unavailable.").waitFor();
        await pg.pool.query("GRANT SELECT ON models TO weight_index_app");
        const contributor=await seed(pg,origin);
        await button("Try again").click();
        await button("Shared, Example/Shared").waitFor();
        await button("Retry").click();
        await text("4 verified backups");
        await button("Find & Run").click();
        await page.getByLabel("Format",{exact:true}).selectOption("gguf");
        await page.getByText("No matching models").waitFor();
        await button("Preserve Storage").click();
        await text("2 models have no verified backups.");
        assert.deepEqual(await page.locator(".network li").allTextContents(),
          ["4 verified backups","16.4 KB verified storage","1 active seeder"]);
        assert.deepEqual((await page.locator("tbody .status").allTextContents()).sort(),
          ["At risk","Critical","Critical","Healthy"]);
        assert.deepEqual(await page.locator(".filters span").allTextContents(),["4","2","1","1"]);
        await text("4 models · 16.4 KB total");
        await button("Shared, Example/Shared").waitFor();
        assert.equal(await page.locator("tbody tr").count(),4);
        assert.equal(await page.locator("tr").filter({hasText:"Shared"}).locator(".seeds").innerText(),"1 seeder");
        // Seeders only show for shareable models that have at least one.
        assert.equal(await page.locator("tr").filter({hasText:"Restricted"}).locator(".seeds").count(),0);
        assert.equal(await page.locator(".segments .filled").count(),4);
        if (process.env.UI_CAPTURE === "1") await page.screenshot({path:join(web,".next/desktop.png")});
        const focused = async (name:string) => assert.ok(await button(name).evaluate(el => el === document.activeElement),name);
        const search = page.getByRole("textbox",{name:"Search models"});
        await page.keyboard.press("/");
        assert.ok(await search.evaluate(el => el === document.activeElement));
        await page.keyboard.type("Example/");
        assert.equal(await search.inputValue(),"Example/");
        await button("Clear search").click();
        assert.ok(await search.evaluate(el => el === document.activeElement));
        await button("Recent activity").click();
        await page.keyboard.press("/");
        await focused("Close");
        assert.equal(await search.inputValue(),"");
        const handle = "Contributor " + contributor.profile_id.slice(0,13);
        await button(handle).waitFor();
        assert.equal(await dialog.locator("li").count(),1);
        assert.doesNotMatch(await dialog.innerText(),/Restricted|nonce|node_id|ed25519/);
        await button(handle).click();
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
        await search.focus();
        await page.keyboard.press("Tab");
        await focused("Contribute storage");
        await button("All models").focus();
        await page.keyboard.press("Tab");
        await focused("Critical");
        await page.keyboard.press("Tab");
        await focused("At risk");
        await page.keyboard.press("Space");
        await button("Restricted, Example/Restricted").waitFor({state:"detached"});
        await button("Shared, Example/Shared").waitFor();
        assert.equal(await page.locator("tbody tr").count(),1);
        const row = button("Shared, Example/Shared");
        await page.keyboard.press("Tab");
        await focused("Healthy");
        await page.keyboard.press("Tab");
        const sizeSort = page.getByRole("button",{name:/^size$/i});
        const backupSort = page.getByRole("button",{name:/^backups$/i});
        assert.ok(await sizeSort.evaluate(el => document.activeElement === el));
        await page.keyboard.press("Tab");
        assert.ok(await backupSort.evaluate(el => document.activeElement === el));
        await page.keyboard.press("Tab");
        await focused("Shared, Example/Shared");
        await page.keyboard.press("Enter");
        await dialog.waitFor();
        const checksum = sha(Buffer.alloc(4096,7));
        const file = dialog.locator(".manifest summary").first();
        await file.waitFor();
        assert.equal(await dialog.locator("code:visible").count(),4);
        await capture("details");
        await focused("Close");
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
        assert.ok(await row.evaluate(el => document.activeElement === el));
        await button("Healthy").click();
        await button("Restricted, Example/Restricted").click();
        await text("Verification only. Direct mirrors disabled by model license.");
        assert.equal(await button("Copy pull command").count(),0);
        assert.equal(await button("Copy magnet").count(),0);
        await button("Close").click();
        await button("Critical").click();
        await button("Unpublished, Lab/Unpublished").click();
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
        await button("Find models to preserve").click();
        await button("Shared, Example/Shared").waitFor();
        assert.equal(await button("Unpublished, Lab/Unpublished").count(),0);
        assert.equal(await button("Restricted, Example/Restricted").count(),0);
        const space = page.getByLabel(/Free space/);
        await space.fill("1e5");
        await text("Enter a positive amount up to 9,007,199 GB.");
        assert.equal(await page.locator("tbody tr").count(),0);
        await space.fill("1");
        await page.getByLabel("Storage unit").selectOption("GB");
        await text("1 model fits 1 GB");
        await page.setViewportSize({width:320,height:800});
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await capture("finder-320");
        await button("Shared, Example/Shared").click();
        await dialog.getByText("Revision details").click();
        await button("Copy repository").click();
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()),"Example/Shared");
        await page.evaluate(() => navigator.clipboard.writeText("untouched"));
        await page.setViewportSize({width:1280,height:720});
        await button("Close").click();
        await button("Show all models").click();
        await search.fill("bad input");
        await text("Use a publisher or model ID without spaces.");
        await search.fill("notfound");
        await page.getByText("No matching models").waitFor();
        await button("Clear filters").click();
        await search.fill("restricted");
        await button("Restricted, Example/Restricted").waitFor();
        await button("Unpublished, Lab/Unpublished").waitFor({state:"detached"});
        assert.equal(await page.locator("tbody tr").count(),1);
        await button("Clear search").click();
        await button("Unpublished, Lab/Unpublished").waitFor();
        for (const width of [390,320]) {
          await page.setViewportSize({width,height:800});
          const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
          assert.ok(await fits());
          const bounds = await page.locator("tbody tr, .network, .sync, .search, .filters, .heading, .tools").evaluateAll(items =>
            items.map(el => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth));
          assert.equal(bounds.length,10);
          assert.ok(bounds.every(Boolean));
          if (process.env.UI_CAPTURE === "1") await page.screenshot({path:join(web,`.next/mobile-${width}.png`),fullPage:true});
          assert.equal(await page.locator("tr").filter({hasText:"Shared"}).locator(".seeds").count(),0);
          await button("How it works").click();
          await dialog.getByText("Which models need help?").waitFor();
          await dialog.getByRole("button",{name:"Contribute storage"}).click();
          await dialog.getByLabel(/Available space/).waitFor();
          await capture("setup-"+width);
          await button("Close").click();
          await button("Contribute storage").click();
          await dialog.waitFor();
          assert.ok((await dialog.innerText()).includes("register --registry "+origin+" --bytes"));
          assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
          await button("Close").click();
          await button("Shared, Example/Shared").click();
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
        }
        const refresh = page.getByRole("button",{name:/Refresh registry/});
        // Restore policy, then replace the pin while its dialog is open.
        await pg.pool.query("UPDATE models SET redistribution_allowed=true WHERE hf_repo_id='Example/Shared'");
        await pg.pool.query("UPDATE models SET bt_v2_infohash=$1 WHERE hf_repo_id='Example/Shared'",[swarm]);
        await refresh.click();
        await page.locator("tr").filter({hasText:"Shared"}).locator(".download").waitFor();
        assert.equal(await page.locator("tr").filter({hasText:"Shared"}).locator(".seeds").count(),0);
        assert.ok(await refresh.evaluate(el => el===document.activeElement));
        await row.click();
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
        await row.click();
        await page.getByText("Manifest unavailable.").waitFor();
        await button("Close").click();
        await refresh.click();
        await text("3 verified backups");
        await row.click();
        await dialog.getByText("Revision details").click();
        await text("c".repeat(40));
        await file.click();
        await text(sha(Buffer.from("x")));
        assert.equal(await button("Copy magnet").count(),0);
        await button("Close").click();
        for (let i=0; i<7; i++) {
          const repo = "Page/Model-" + i;
          const content = Buffer.alloc(2+i,7);
          await saveRevision(pg.db,parseRevision({repo,originCountry:"US"}, {
            id:repo,sha:"e".repeat(40),siblings:[{rfilename:"file",size:content.length,blobId:"d".repeat(40),
              lfs:{size:content.length,sha256:sha(content)}}],
          }));
        }
        await page.getByRole("button",{name:/Refresh registry/}).click();
        await button("Next").waitFor();
        const rows = page.locator("tbody tr .identity button");
        const first = await rows.allTextContents();
        assert.equal(first.length,10);
        await rows.last().focus();
        await page.keyboard.press("Tab");
        const familyLink=page.locator("tbody tr").last().locator(".family-link");
        if(await familyLink.count()){
          assert.ok(await familyLink.evaluate(el=>el===document.activeElement));
          await page.keyboard.press("Tab");
        }
        const downloadButton=page.locator("tbody tr").last().locator(".download");
        if(await downloadButton.count()){
          assert.ok(await downloadButton.evaluate(el=>el===document.activeElement));
          await page.keyboard.press("Tab");
        }
        await focused("Next");
        await page.keyboard.press("Enter");
        await page.locator("tbody tr").first().waitFor();
        assert.equal(await rows.count(),1);
        assert.ok(await page.locator("#registry").evaluate(el => el===document.activeElement));
        assert.equal(new Set([...first,...await rows.allTextContents()]).size,11);
        await button("Previous").click();
        await button("Next").waitFor();
        await page.locator("tbody tr").nth(9).waitFor();
        assert.deepEqual(await rows.allTextContents(),first);
        await sizeSort.click();
        assert.equal(await rows.first().textContent(),"Shared");
        assert.deepEqual((await rows.allTextContents()).slice(1,8),Array.from({length:7},(_,i)=>"Model-"+i));
        await sizeSort.click();
        assert.equal(await page.locator("th[aria-sort=descending]").count(),1);
        await button("Next").click();
        assert.deepEqual(await rows.allTextContents(),["Shared"]);
        await backupSort.click();
        assert.equal(await rows.count(),10);
        assert.ok(!(await rows.allTextContents()).includes("Restricted"));
        await backupSort.click();
        assert.equal(await rows.first().textContent(),"Restricted");
        await page.locator("tbody tr").first().click({position:{x:16,y:16}});
        await dialog.getByText("Revision details").click();
        await text("Example/Restricted");
        await button("Close").click();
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
        await button("Other, google-other/Other").waitFor();
        assert.equal(await page.locator("tbody tr").count(),2);
        assert.equal(await page.locator("tr").filter({hasText:"google-other"}).locator(".avatar img").count(),0);
        assert.equal(await page.locator("tr").filter({hasText:"gemma-2-27b"}).locator(".avatar img").count(),1);
        await search.fill("Mixtral");
        await button("Mixtral-8x22B-v0.1, mistralai/Mixtral-8x22B-v0.1").waitFor();
        await search.fill("");
        await button("Refresh registry").click();
        await button("Next").waitFor();
        await sizeSort.click();
        await sizeSort.click();
        for (const [repo,logo] of samples) {
          if (!logo) continue;
          const row = page.getByRole("row").filter({has:button(repo.split("/")[1] + ", " + repo)});
          const image = row.locator(".avatar img");
          assert.equal(await image.getAttribute("src"), "/logos/" + logo + ".svg");
          await image.evaluate(async el => { await (el as HTMLImageElement).decode(); });
        }
        await sizeSort.evaluate(el => (el as HTMLElement).blur());
        for (const width of [320,390,768,791,961,1151,1440]) {
          await page.setViewportSize({width,height:850});
          if (process.env.UI_CAPTURE === "1" && [320,390,768,1440].includes(width)) {
            await page.evaluate(() => window.scrollTo(0,0));
            await page.screenshot({path:join(web,`.next/registry-${width}.png`)});
          }
          assert.deepEqual(await page.locator(".top .wrap, .heading, .network, .sync, .filters, .search, .tools, tbody tr, .identity").evaluateAll(
            els => els.filter(el => el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > innerWidth)
              .map(el => el.className)),[],`Overflow at ${width}px`);
        }
        for (const width of [1440,390,320]) {
          await page.setViewportSize({width,height:850});
          await button("LFM3-1.7B, LiquidAI/LFM3-1.7B").click();
          await file.waitFor();
          await dialog.locator(".avatar img").evaluate(el => (el as HTMLImageElement).decode());
          assert.equal(await dialog.locator(".avatar img").getAttribute("src"),"/logos/liquid.svg");
          await text("Waiting for 1 trusted checksum.");
          await capture("liquid-"+width);
          assert.ok(await dialog.locator(".panel-body").evaluate(el => el.scrollWidth <= el.clientWidth));
          await button("Close").click();
        }
        await page.goto(origin+"/models/Qwen/Qwen2.5-72B");
        await page.getByText("GPU memory by context").waitFor();
        await page.getByText("Q4_K_M",{exact:false}).first().waitFor();
        assert.equal(await page.locator(".memory tbody tr").count(),4);
        assert.deepEqual(await page.locator(".memory th:visible").allTextContents(),["Weights","4K","8K","32K"]);
        await capture("model-page");
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.deepEqual(problems,[]);
        const form=await browser.newPage();
        form.setDefaultTimeout(10000);
        await form.goto(origin+"/submit");
        await form.getByLabel("Hugging Face URL").fill("https://huggingface.co/Qwen/Qwen2.5-72B");
        await form.getByRole("button",{name:"Submit model"}).click();
        await form.getByText("This repository is in the registry.",{exact:false}).waitFor();
        await form.close();
      } finally { await browser.close(); }
    } finally {
      if (server.connected) server.disconnect();
      if (server.exitCode === null && server.signalCode === null) await once(server,"exit");
    }
  });
