import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { assignmentWrite } from "../assignments";
import { nodeWrite } from "../api";
import { backupWrite } from "../backups";
import { catalogRead } from "../catalog";
import { challengeWrite } from "../challenges";
import { buildBank } from "./bank";
import { parseRevision, saveRevision } from "./huggingface";
import { testPostgres } from "./test-postgres";

const origin = "https://registry.example";
const run = promisify(execFile);
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const ask = "/api/challenges/request", answer = "/api/challenges/verify";

function identity() {
  const pair = generateKeyPairSync("ed25519");
  const key = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  return { key, privateKey: pair.privateKey };
}

function client(app: NodePgDatabase, key: string, privateKey: KeyObject) {
  function request(target: string, input: object | string) {
    const body = typeof input === "string" ? input : JSON.stringify(input);
    const nonce = randomBytes(32).toString("hex"), ts = Math.floor(Date.now() / 1000);
    const msg = ["weight-index/v2", origin, "POST", target, ts, nonce, digest(Buffer.from(body))].join("\n");
    const sig = sign(null, Buffer.from(msg), privateKey).toString("hex");
    return new Request(origin + target, { method: "POST", body, headers: { "content-type": "application/json",
      authorization: `Ed25519 key=${key},ts=${ts},nonce=${nonce},sig=${sig}` } });
  }
  const withdraw = (snapshot_id: string, min_others?: number) =>
    backupWrite(app, origin, request("/api/backups/withdraw",
      min_others === undefined ? { snapshot_id } : { snapshot_id, min_others }), "withdraw");
  const list = async () => {
    const result = await backupWrite(app, origin, request("/api/backups/list", {}), "list");
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("cache-control"), "private, no-store");
    const raw = await result.text();
    assert.doesNotMatch(raw, /node_id|nonce|expected_digest|magnet|infohash|ed25519|withdrawn_at/);
    return JSON.parse(raw);
  };
  const issue = (file_id: string) => challengeWrite(app, origin, request(ask, { file_id }), ask);
  const prove = async (file: string, bytes: Buffer) => {
    const proof = await (await issue(file)).json();
    assert.equal(proof.file_id, file);
    const body = { challenge_id: proof.challenge_id,
      digest: digest(Buffer.concat([Buffer.from(proof.nonce, "hex"), bytes.subarray(proof.offset, proof.offset + proof.length)])) };
    const verdict = await challengeWrite(app, origin, request(answer, body), answer);
    assert.equal((await verdict.json()).backup_verified, true);
  };
  const reserve = (snapshot_id: string) =>
    assignmentWrite(app, origin, request("/api/assignments/reserve", { snapshot_id }), "reserve");
  return { request, withdraw, list, issue, prove, reserve };
}

async function fixture(t: TestContext, db: NodePgDatabase, pool: Pool, app: NodePgDatabase) {
  const dir = await mkdtempDisposable(join(tmpdir(), "withdraw-"));
  t.after(() => dir.remove());
  async function seed(name: string, size: number, license?: string, draws = 8) {
    const repo = "org/" + name, bytes = randomBytes(size);
    await saveRevision(db, parseRevision({ repo, originCountry: "US" }, {
      id: repo, sha: "a".repeat(40), ...(license ? { cardData: { license } } : {}),
      siblings: [{ rfilename: "weights", size, blobId: "b".repeat(40), lfs: { size, sha256: digest(bytes) } }],
    }));
    const { rows: [row] } = await pool.query(`SELECT s.id,f.id AS file FROM model_files f
      JOIN model_snapshots s ON s.id=f.snapshot_id JOIN models m ON m.id=s.model_id
      WHERE m.hf_repo_id=$1 AND s.hf_commit_sha=m.current_hf_commit_sha`, [repo]);
    const folder = join(dir.path, name);
    await mkdir(folder);
    await writeFile(join(folder, "weights"), bytes);
    await buildBank(db, row.id, folder, draws);
    return { id: String(row.id), file: String(row.file), bytes, folder };
  }
  async function member(capacity = 100) {
    const { key, privateKey } = identity();
    const user = client(app, key, privateKey);
    const target = "/api/nodes/register";
    const created = await nodeWrite(app, origin, user.request(target, { capacity_bytes: capacity }), target);
    assert.equal(created.status, 201);
    return { ...user, id: String((await created.json()).node_id) };
  }
  const copies = async (snapshot: string) => Number((await pool.query(
    "SELECT verified_backup_count AS n FROM verified_backup_counts WHERE snapshot_id=$1", [snapshot])).rows[0].n);
  return { dir, seed, member, copies };
}

test("a withdrawn copy stops counting at once and counts again only after a later proof", { timeout: 120000 }, async t => {
  const veteran = identity();
  const veteranId = randomUUID(), history = randomUUID(), historyFile = randomUUID();
  const historyBytes = randomBytes(7), historySha = "d".repeat(40);
  const { db, pool, app } = await testPostgres(t, async old => {
    // A pass from yesterday predates the withdrawal and the renewal window.
    await old.query("INSERT INTO models(hf_repo_id,display_name,publisher) VALUES ('org/history','history','org')");
    await old.query("INSERT INTO model_snapshots(id,model_id,hf_commit_sha) SELECT $1,id,$2 FROM models",[history,historySha]);
    await old.query(`INSERT INTO model_files(id,snapshot_id,path,size_bytes,is_lfs,sha256,sha256_source)
      VALUES ($1,$2,'weights',7,true,$3,'hf_lfs')`,[historyFile,history,digest(historyBytes)]);
    await old.query("UPDATE model_snapshots SET sealed_at=now()");
    await old.query("INSERT INTO nodes(id,auth_method,ed25519_public_key) VALUES ($1,'ed25519',$2)",[veteranId,veteran.key]);
    await old.query("INSERT INTO node_backups(node_id,file_id) VALUES ($1,$2)",[veteranId,historyFile]);
    const proof = randomUUID(), secret = randomBytes(32);
    await old.query(`INSERT INTO verification_challenges
      (id,file_id,node_id,"offset",length,nonce,expected_digest,reference_source,status,issued_at,expires_at)
      SELECT $1,$2,$3,0,7,$4,$5,'precomputed','issued',stamp,stamp+interval '10 minutes'
      FROM (SELECT now()-interval '1 day' AS stamp) a`,
      [proof,historyFile,veteranId,secret.toString("hex"),digest(Buffer.concat([secret,historyBytes]))]);
    await old.query(`UPDATE verification_challenges SET status='passed',response_digest=expected_digest,
      responded_at=issued_at+interval '1 minute' WHERE id=$1`,[proof]);
  });
  await pool.query("UPDATE models SET current_hf_commit_sha=$1 WHERE hf_repo_id='org/history'",[historySha]);
  await pool.query("UPDATE nodes SET capacity_bytes=100 WHERE id=$1",[veteranId]);
  const { dir, seed, member, copies } = await fixture(t, db, pool, app);
  await writeFile(join(dir.path, "weights"), historyBytes);
  await buildBank(db, history, dir.path, 8);

  // A historical holder can renew, but cannot reuse a pass from before its withdrawal.
  const old = client(app, veteran.key, veteran.privateKey);
  assert.equal(await copies(history), 1);
  const before = await old.list();
  assert.equal(before.capacity_bytes, "100");
  assert.equal(before.committed_bytes, "7");
  assert.equal(before.total_holdings, 1);
  assert.deepEqual(before.holdings, [{ snapshot_id: history, hf_repo_id: "org/history", committed_bytes: "7",
    total_bytes: "7", verified_copies: 1, complete: true, current: true, planned: false, open_check: false }]);
  // A model with no current commit lists as not current instead of failing the list.
  await pool.query("UPDATE models SET current_hf_commit_sha=NULL WHERE hf_repo_id='org/history'");
  assert.equal((await old.list()).holdings[0].current, false);
  await pool.query("UPDATE models SET current_hf_commit_sha=$1 WHERE hf_repo_id='org/history'",[historySha]);
  assert.equal((await (await old.issue(historyFile)).json()).error, "recent_pass");
  const gone = await old.withdraw(history);
  assert.equal(gone.status, 200);
  assert.deepEqual(await gone.json(), { withdrawn: history });
  assert.equal(await copies(history), 0);
  assert.deepEqual(await old.list(), { capacity_bytes: "100", committed_bytes: "0", total_holdings: 0, holdings: [] });
  assert.equal((await old.withdraw(history)).status, 200);
  await old.prove(historyFile, historyBytes);
  assert.equal(await copies(history), 1);
  assert.equal((await old.list()).holdings[0].complete, true);

  // Withdrawal changes only the signer's own evidence.
  const a = await seed("shared", 5), b = await seed("open", 4), c = await seed("planned", 3);
  const keeper = await member(), helper = await member();
  await keeper.prove(a.file, a.bytes);
  await helper.prove(a.file, a.bytes);
  assert.equal(await copies(a.id), 2);
  assert.equal((await helper.list()).holdings[0].verified_copies, 2);
  assert.equal((await keeper.withdraw(a.id)).status, 200);
  assert.equal(await copies(a.id), 1);
  assert.equal((await helper.list()).holdings[0].verified_copies, 1);
  assert.equal((await (await keeper.issue(a.file)).json()).error, "rate_limited");

  // An open challenge must settle first, so it can never be answered from a deleted copy.
  const pending = await member();
  assert.equal((await pending.issue(b.file)).status, 200);
  assert.equal((await pending.list()).holdings[0].open_check, true);
  const open = await pending.withdraw(b.id);
  assert.equal(open.status, 409);
  assert.equal((await open.json()).error, "challenge_open");

  // A plan ends with the withdrawal and frees its budget.
  const planner = await member(3);
  assert.equal((await planner.reserve(c.id)).status, 201);
  const plan = await planner.list();
  assert.equal(plan.committed_bytes, "3");
  assert.equal(plan.holdings[0].planned, true);
  assert.equal(plan.holdings[0].complete, false);
  assert.equal((await planner.withdraw(c.id)).status, 200);
  assert.equal((await pool.query("SELECT FROM reservations WHERE node_id=$1", [planner.id])).rowCount, 0);
  assert.equal((await planner.list()).committed_bytes, "0");

  for (const snapshot of [randomUUID(), b.id]) {
    const missing = await planner.withdraw(snapshot);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, "backup_not_found");
  }
  for (const input of [{ snapshot_id: a.id, node_id: helper.id }, { snapshot_id: "bad" },
    `{"snap\\u0073hot_id":"${a.id}"}`, `{"snapshot_id":"${a.id}","snapshot_id":"${a.id}"}`,
    { snapshot_id: a.id, min_others: 0 }, { snapshot_id: a.id, min_others: 11 },
    { snapshot_id: a.id, min_others: "3" }, { snapshot_id: a.id, min_others: 1.5 },
    `{"snapshot_id":"${a.id}","min_others":3,"min_others":3}`]) {
    const rejected = await backupWrite(app, origin, helper.request("/api/backups/withdraw", input), "withdraw");
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error, "invalid_backup");
  }
  assert.equal((await backupWrite(app, origin, helper.request("/api/backups/list", { all: true }), "list")).status, 400);
  assert.equal((await backupWrite(app, origin, helper.request("/api/backups/list", { snapshot_id: "bad" }), "list")).status, 400);
  const named = await backupWrite(app, origin, helper.request("/api/backups/list", { snapshot_id: a.id }), "list");
  assert.equal(named.status, 200);
  assert.deepEqual((await named.json()).holdings.map((h: { snapshot_id: string }) => h.snapshot_id), [a.id]);
  const crossed = helper.request("/api/backups/withdraw", { snapshot_id: a.id });
  crossed.headers.set("authorization", helper.request("/api/backups/list", { snapshot_id: a.id }).headers.get("authorization")!);
  assert.equal((await backupWrite(app, origin, crossed, "withdraw")).status, 401);
  const replay = helper.request("/api/backups/withdraw", { snapshot_id: a.id });
  assert.equal((await backupWrite(app, origin, replay.clone(), "withdraw")).status, 200);
  assert.equal((await (await backupWrite(app, origin, replay, "withdraw")).json()).error, "replayed");
  assert.equal(await copies(a.id), 0);

  await pool.query("UPDATE nodes SET status='suspended' WHERE id=$1", [helper.id]);
  assert.equal((await helper.withdraw(a.id)).status, 401);
  assert.equal((await app.execute(sql`SELECT has_column_privilege(current_user,'node_backups','withdrawn_at','UPDATE') AS direct`)).rows[0]?.direct, false);
});

test("withdrawing cannot drain a file's draws or hold back the renewal draw", { timeout: 120000 }, async t => {
  const drainer = identity();
  const drainerId = randomUUID(), pin = randomUUID(), file = randomUUID();
  const bytes = randomBytes(7), commit = "e".repeat(40);
  const { db, pool, app } = await testPostgres(t, async old => {
    // Three draws in the last week, made before the clock guards exist.
    await old.query("INSERT INTO models(hf_repo_id,display_name,publisher) VALUES ('org/drained','drained','org')");
    await old.query("INSERT INTO model_snapshots(id,model_id,hf_commit_sha) SELECT $1,id,$2 FROM models",[pin,commit]);
    await old.query(`INSERT INTO model_files(id,snapshot_id,path,size_bytes,is_lfs,sha256,sha256_source)
      VALUES ($1,$2,'weights',7,true,$3,'hf_lfs')`,[file,pin,digest(bytes)]);
    await old.query("UPDATE model_snapshots SET sealed_at=now()");
    await old.query("INSERT INTO nodes(id,auth_method,ed25519_public_key) VALUES ($1,'ed25519',$2)",[drainerId,drainer.key]);
    await old.query("INSERT INTO node_backups(node_id,file_id) VALUES ($1,$2)",[drainerId,file]);
    for (const days of [1, 2, 3]) {
      const proof = randomUUID(), secret = randomBytes(32);
      await old.query(`INSERT INTO verification_challenges
        (id,file_id,node_id,"offset",length,nonce,expected_digest,reference_source,status,issued_at,expires_at)
        SELECT $1,$2,$3,0,7,$4,$5,'precomputed','issued',stamp,stamp+interval '10 minutes'
        FROM (SELECT now()-make_interval(days=>$6) AS stamp) a`,
        [proof,file,drainerId,secret.toString("hex"),digest(Buffer.concat([secret,bytes])),days]);
      await old.query(`UPDATE verification_challenges SET status='passed',response_digest=expected_digest,
        responded_at=issued_at+interval '1 minute' WHERE id=$1`,[proof]);
    }
  });
  await pool.query("UPDATE models SET current_hf_commit_sha=$1 WHERE hf_repo_id='org/drained'",[commit]);
  await pool.query("UPDATE nodes SET capacity_bytes=100 WHERE id=$1",[drainerId]);
  const { dir, seed, member } = await fixture(t, db, pool, app);
  await writeFile(join(dir.path, "weights"), bytes);
  await buildBank(db, pin, dir.path, 8);

  // Without a withdrawal the key just renews on schedule. After one, a key
  // that already drew three times this week must wait.
  const loop = client(app, drainer.key, drainer.privateKey);
  assert.equal((await (await loop.issue(file)).json()).error, "recent_pass");
  // Three draws since an older withdrawal: a resumed run still reuses its valid pass.
  await pool.query("UPDATE node_backups SET withdrawn_at=now()-interval '4 days' WHERE node_id=$1", [drainerId]);
  assert.equal((await (await loop.issue(file)).json()).error, "recent_pass");
  assert.equal((await loop.withdraw(pin)).status, 200);
  assert.equal((await (await loop.issue(file)).json()).error, "rate_limited");
  assert.equal((await pool.query("SELECT FROM verification_challenges WHERE file_id=$1 AND status='banked'", [file])).rowCount, 8);

  // A pass from a deleted copy does not reserve the last draw for renewal.
  const last = await seed("last", 6, undefined, 2);
  const ready = async () => Boolean((await pool.query(
    "SELECT bank_ready FROM verified_backup_counts WHERE snapshot_id=$1", [last.id])).rows[0].bank_ready);
  const first = await member(), second = await member();
  await first.prove(last.file, last.bytes);
  assert.equal(await ready(), false);
  assert.equal((await (await second.issue(last.file)).json()).error, "no_trusted_reference");
  assert.equal((await first.withdraw(last.id)).status, 200);
  assert.equal(await ready(), true);
  await second.prove(last.file, last.bytes);
});

test("racing withdrawals keep the copies they ask for", { timeout: 120000 }, async t => {
  const { db, pool, app } = await testPostgres(t);
  const { seed, member, copies } = await fixture(t, db, pool, app);
  const kept = await seed("kept", 5);
  const holders = [await member(), await member(), await member(), await member(), await member()];
  for (const h of holders) await h.prove(kept.file, kept.bytes);
  assert.equal(await copies(kept.id), 5);

  // Each racer sees four others. Only two may leave if three must remain.
  const results = await Promise.all(holders.slice(0, 4).map(h => h.withdraw(kept.id, 3)));
  const codes = await Promise.all(results.map(async r => r.status === 200 ? "ok" : (await r.json()).error));
  assert.deepEqual(codes.filter(c => c === "ok").length, 2);
  assert.deepEqual(codes.filter(c => c !== "ok"), ["too_few_copies", "too_few_copies"]);
  assert.equal(await copies(kept.id), 3);
  // Without a floor the key decides alone.
  const stayed = holders.find((_, i) => i < 4 && codes[i] !== "ok")!;
  assert.equal((await stayed.withdraw(kept.id)).status, 200);
  assert.equal(await copies(kept.id), 2);

});

test("a withdrawal closes checks that ran out, so a fresh copy starts clean", { timeout: 120000 }, async t => {
  const slow = identity();
  const slowId = randomUUID(), pin = randomUUID(), file = randomUUID();
  const bytes = randomBytes(7), commit = "f".repeat(40);
  const { db, pool, app } = await testPostgres(t, async old => {
    // A check issued 15 minutes ago that ran out 5 minutes ago, never swept.
    await old.query("INSERT INTO models(hf_repo_id,display_name,publisher) VALUES ('org/late','late','org')");
    await old.query("INSERT INTO model_snapshots(id,model_id,hf_commit_sha) SELECT $1,id,$2 FROM models",[pin,commit]);
    await old.query(`INSERT INTO model_files(id,snapshot_id,path,size_bytes,is_lfs,sha256,sha256_source)
      VALUES ($1,$2,'weights',7,true,$3,'hf_lfs')`,[file,pin,digest(bytes)]);
    await old.query("UPDATE model_snapshots SET sealed_at=now()");
    await old.query("INSERT INTO nodes(id,auth_method,ed25519_public_key) VALUES ($1,'ed25519',$2)",[slowId,slow.key]);
    await old.query("INSERT INTO node_backups(node_id,file_id) VALUES ($1,$2)",[slowId,file]);
    const secret = randomBytes(32);
    await old.query(`INSERT INTO verification_challenges
      (id,file_id,node_id,"offset",length,nonce,expected_digest,reference_source,status,issued_at,expires_at)
      VALUES ($1,$2,$3,0,7,$4,$5,'precomputed','issued',now()-interval '15 minutes',now()-interval '5 minutes')`,
      [randomUUID(),file,slowId,secret.toString("hex"),digest(Buffer.concat([secret,bytes]))]);
  });
  await pool.query("UPDATE models SET current_hf_commit_sha=$1 WHERE hf_repo_id='org/late'",[commit]);
  await pool.query("UPDATE nodes SET capacity_bytes=100 WHERE id=$1",[slowId]);
  const { dir, copies } = await fixture(t, db, pool, app);
  await writeFile(join(dir.path, "weights"), bytes);
  await buildBank(db, pin, dir.path, 8);

  const user = client(app, slow.key, slow.privateKey);
  assert.equal((await user.withdraw(pin)).status, 200);
  const { rows: [after] } = await pool.query(`SELECT c.status,b.consecutive_failures AS failures
    FROM verification_challenges c JOIN node_backups b ON b.node_id=c.node_id AND b.file_id=c.file_id
    WHERE c.node_id=$1`, [slowId]);
  assert.deepEqual(after, { status: "expired", failures: 0 });
  await user.prove(file, bytes);
  assert.equal(await copies(pin), 1);
});

test("compiled client makes room for a model by dropping only widely kept copies", { timeout: 300000 }, async t => {
  const { stdout } = await run("cargo", ["build", "--locked", "--bin", "weight-index", "--message-format=json"],
    { maxBuffer: 16 * 1024 * 1024 });
  const binary = stdout.trim().split("\n").map(line => JSON.parse(line))
    .find(r => r.target?.name === "weight-index" && r.executable)?.executable;
  assert.equal(typeof binary, "string");
  const { db, pool, app } = await testPostgres(t);
  const { dir, seed, member, copies } = await fixture(t, db, pool, app);
  const popular = await seed("popular", 5), rare = await seed("rare", 4);
  const wanted = await seed("wanted", 5, "mit"), bigger = await seed("bigger", 8);
  const long = await seed("l".repeat(96), 2);
  for (let i = 0; i < 3; i++) await (await member()).prove(popular.file, popular.bytes);

  const seen: string[] = [];
  const server = createServer((req, res) => {
    void dispatch().catch(() => res.writeHead(500).end());
    async function dispatch() {
      const url = new URL(req.url!, address);
      const chunks: Buffer[] = [];
      for await (const part of req) chunks.push(part);
      const body = Buffer.concat(chunks);
      seen.push(req.method + " " + url.pathname);
      let response: Response;
      if (req.method === "GET") {
        assert.equal(req.headers.authorization, undefined);
        const endpoint = url.pathname.slice(5) as "models" | "manifest";
        response = await catalogRead(app, new Request(url), endpoint);
      } else {
        // Weight bytes never travel to the registry: every signed body is small JSON.
        assert.ok(body.length <= 256);
        const request = new Request(url, { method: "POST", body, headers: {
          "content-type": req.headers["content-type"]!, authorization: req.headers.authorization! } });
        const [, , group, action] = url.pathname.split("/");
        response = group === "backups" ? await backupWrite(app, origin, request, action as "list" | "withdraw")
          : group === "assignments" ? await assignmentWrite(app, origin, request, action as "reserve")
          : group === "nodes" ? await nodeWrite(app, origin, request, url.pathname as "/api/nodes/register")
          : await challengeWrite(app, origin, request, url.pathname as typeof ask);
      }
      res.writeHead(response.status, { "content-type": "application/json" }).end(await response.text());
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const port = (server.address() as { port: number }).port;
  const address = "http://127.0.0.1:" + port;
  const origin = address;
  const key = join(dir.path, "node.key");
  const cli = (...args: string[]) => run(binary, ["--key", key, ...args], { cwd: dir.path, timeout: 30000 });
  await cli("init");
  await cli("register", "--registry", origin, "--bytes", "10");
  for (const item of [popular, rare])
    await cli("verify", "--registry", origin, "--snapshot", item.id, "--root", item.folder);
  assert.equal(await copies(popular.id), 4);
  assert.equal(await copies(rare.id), 1);
  const listing = (await cli("holdings", "--registry", origin)).stdout;
  assert.match(listing, /9 bytes of 10 bytes committed/);
  assert.match(listing, /org\/popular .* safe to drop/);
  assert.match(listing, /org\/rare .* only copy/);

  // Declining the prompt changes nothing.
  const declined = run(binary, ["--key", key, "use", "--registry", origin, "org/wanted"], { cwd: dir.path, timeout: 30000 });
  declined.child.stdin!.end("n\n");
  await assert.rejects(declined, /Nothing changed/);
  assert.equal(await copies(popular.id), 4);

  // Hugging Face ids ignore case. The registry's spelling is used from here on.
  const used = (await cli("use", "--registry", origin, "--root", dir.path, "--yes", "Org/Wanted")).stdout;
  assert.match(used, /org\/popular .* 3 others keep it/);
  assert.doesNotMatch(used, /org\/rare/);
  assert.match(used, /Dropped org\/popular/);
  assert.match(used, /Planned org\/wanted/);
  assert.ok(used.includes(`hf download org/wanted --revision ${"a".repeat(40)} --local-dir ${join(dir.path, "org", "wanted")}`));
  assert.match(used, /license allows sharing/);
  assert.equal(await copies(popular.id), 3);
  assert.equal(await copies(rare.id), 1);
  assert.equal((await pool.query("SELECT FROM reservations WHERE snapshot_id=$1", [wanted.id])).rowCount, 1);

  // The only copy, the planned model and anything in use are never offered.
  await assert.rejects(cli("use", "--registry", origin, "--yes", "org/bigger"), /Not enough room/);
  await assert.rejects(cli("use", "--registry", origin, "org/missing"), /Not in the registry/);
  await assert.rejects(cli("use", "--registry", origin, "../key"), /repository id/);
  assert.match((await cli("holdings", "--registry", origin)).stdout, /\* org\/wanted .* planned/);
  await assert.rejects(cli("withdraw", "--registry", origin, "--snapshot", bigger.id), /no copy or plan/);
  assert.match((await cli("withdraw", "--registry", origin, "--snapshot", rare.id)).stdout, /Withdrawn/);
  assert.equal(await copies(rare.id), 0);
  assert.match((await cli("unuse", "org/wanted")).stdout, /no longer marked in use/);
  await assert.rejects(cli("unuse", "org/wanted"), /not on the in-use list/);

  // The catalog search takes 96 characters. Longer ids still resolve exactly.
  assert.match((await cli("use", "--registry", origin, "org/" + "l".repeat(96))).stdout,
    new RegExp(`Planned org/${"l".repeat(96)} `));
  assert.equal((await pool.query("SELECT FROM reservations WHERE snapshot_id=$1", [long.id])).rowCount, 1);
  assert.ok(seen.every(line => /^(GET \/api\/(models|manifest)|POST \/api\/(nodes|challenges|backups|assignments)\/[a-z]+)$/.test(line)));
});
