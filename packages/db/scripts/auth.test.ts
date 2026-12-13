import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { test } from "node:test";
import vector from "../../../fixtures/signed-write.json";
import targets from "../../../fixtures/write-targets.json";
import { submit } from "../api";
import { memoryConfig } from "./huggingface";
import { admitWrite } from "../auth";
import { checkSignature } from "../signature";
import { testPostgres } from "./test-postgres";

const { audience, path } = vector;
const method = "POST";
const body = Buffer.from(vector.body);

function signer(audience = vector.audience, path = vector.path, body:Buffer = Buffer.from(vector.body)) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  return (timestamp = Math.floor(Date.now() / 1000), nonce = randomBytes(32).toString("hex")) => {
    const message = Buffer.from(["weight-index/v2", audience, method, path, timestamp, nonce,
      createHash("sha256").update(body).digest("hex")].join("\n"));
    const signature = sign(null, message, privateKey).toString("hex");
    return { method, path, body: Buffer.from(body),
      authorization: `Ed25519 key=${key},ts=${timestamp},nonce=${nonce},sig=${signature}` };
  };
}

test("Rust vector and strict Ed25519 message binding", () => {
  const { publicKey, timestamp, nonce, signature } = vector;
  const authorization = `Ed25519 key=${publicKey},ts=${timestamp},nonce=${nonce},sig=${signature}`;
  const request = { method, path, body, authorization };
  assert.deepEqual(checkSignature(audience, request), { key: publicKey, timestamp, nonce });
  assert.equal(checkSignature("https://other.example", request), null);
  const identity = "01" + "00".repeat(31);
  const order = "edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010";
  for (const change of [
    { method: "GET" }, { path: "/api/nodes/update" }, { path: path + "?x=1" },
    { body: Buffer.from(vector.body + " ") }, { body: Buffer.alloc(16385) },
    ...[authorization + ",sig=" + signature, authorization.toUpperCase(),
      authorization.replace(nonce, "00".repeat(32)),
      authorization.replace(String(timestamp), String(timestamp + 1)),
      authorization.replace(signature, "00".repeat(64)),
      authorization.replace(publicKey, "ff".repeat(32)),
      authorization.replace(publicKey, identity),
      authorization.replace(publicKey, "ed" + "ff".repeat(30) + "7f"),
      authorization.replace(signature, identity + signature.slice(64)),
      authorization.replace(signature, signature.slice(0, 64) + order),
      authorization.replace(publicKey, "01" + "00".repeat(31))
        .replace(signature, "01" + "00".repeat(63)),
    ].map(authorization => ({ authorization })),
  ]) assert.equal(checkSignature(audience, { ...request, ...change }), null);
});

test("reject even correctly signed noncanonical origins and targets", () => {
  assert.deepEqual([targets.invalidPaths.length, targets.invalidOrigins.length, targets.localOrigins.length], [7,6,3]);
  for (const target of targets.invalidPaths) assert.equal(checkSignature(audience, signer(audience, target)()), null);
  for (const origin of targets.invalidOrigins) assert.equal(checkSignature(origin, signer(origin)()), null);
  for (const origin of targets.localOrigins) assert.ok(checkSignature(origin, signer(origin)()));
});

test("Postgres serializes replay and per-key quota across connections", { timeout: 90000 }, async t => {
  const { db, pool } = await testPostgres(t);
  // Exercise repeated admissions on the active-node route. Registration itself
  // is now one-time and has its own concurrent budget test.
  const activeSigner = async () => {
    const sign = signer(audience, "/api/nodes/capacity");
    const identity = checkSignature(audience, sign());
    assert.ok(identity);
    await pool.query("INSERT INTO nodes(auth_method,ed25519_public_key) VALUES ('ed25519',$1)", [identity.key]);
    return sign;
  };
  const signRequest = await activeSigner();
  const now = Math.floor(Date.now() / 1000);
  const request = signRequest(now);
  const deny = { ok: false, error: "unauthenticated" };
  for (const invalid of [signRequest(now - 301), signRequest(now + 600), { ...request, body: Buffer.from("{}") }]) {
    assert.deepEqual(await admitWrite(db, audience, invalid), deny);
  }
  assert.equal((await pool.query("SELECT * FROM write_receipts")).rowCount, 0);
  const race = await Promise.all(Array.from({ length: 8 }, () => admitWrite(db, audience, request)));
  assert.ok(pool.totalCount > 1);
  assert.equal(race.filter(item => item.ok).length, 1);
  assert.equal(race.filter(item => !item.ok && item.error === "replayed").length, 7);
  const nonce = /nonce=([a-f0-9]+)/.exec(request.authorization)![1]!;
  assert.deepEqual(await admitWrite(db, audience, signRequest(now + 1, nonce)), { ok: false, error: "replayed" });
  const copy = signRequest(now);
  const pending = admitWrite(db, audience, copy);
  copy.body.fill(0);
  const accepted = await pending;
  assert.ok(accepted.ok);
  assert.deepEqual(accepted.body, body);
  for (let i = 0; i < 117; i++) assert.ok((await admitWrite(db, audience, signRequest())).ok);
  const last = await Promise.all(Array.from({ length: 4 }, () => admitWrite(db, audience, signRequest())));
  assert.equal(last.filter(item => item.ok).length, 1);
  assert.equal(last.filter(item => !item.ok && item.error === "rate_limited").length, 3);
  assert.equal((await pool.query("SELECT * FROM write_receipts")).rowCount, 120);
  await pool.query("UPDATE write_receipts SET accepted_at=clock_timestamp()-interval '61 seconds' WHERE nonce=$1", [nonce]);
  assert.ok((await admitWrite(db, audience, signRequest())).ok);
  assert.deepEqual(await admitWrite(db, audience, signRequest()), { ok: false, error: "rate_limited" });
  const independent = await activeSigner();
  assert.ok((await admitWrite(db, audience, independent(now, nonce))).ok);

  const fresh = await activeSigner();
  const seconds = () => Math.floor(Date.now() / 1000);
  // Sign just after a database second starts. Near its end a +301s integer
  // timestamp can legitimately enter the 300s window while in flight.
  await pool.query("SELECT pg_sleep_until(date_trunc('second',clock_timestamp()) + interval '1 second')");
  const dbSecond = async () => Number((await pool.query(
    "SELECT floor(extract(epoch FROM clock_timestamp())) AS epoch"
  )).rows[0].epoch);
  const start = await dbSecond();
  const tooFarAhead = await admitWrite(db, audience, fresh(start + 301));
  const justInsidePast = await admitWrite(db, audience, fresh(start - 299));
  assert.equal(await dbSecond(), start, "freshness probe crossed a database second");
  assert.deepEqual(tooFarAhead, deny);
  assert.ok(justInsidePast.ok);
  assert.ok((await admitWrite(db, audience, fresh(start + 300))).ok);
  const future = await admitWrite(db, audience, fresh(start + 299));
  assert.ok(future.ok);
  const retained = randomBytes(32).toString("hex");
  const expired = randomBytes(32).toString("hex");
  await pool.query(`INSERT INTO write_receipts(public_key,nonce,accepted_at) VALUES
    ($1,$2,clock_timestamp()-interval '659 seconds'), ($1,$3,clock_timestamp()-interval '661 seconds')`,
    [future.publicKey, retained, expired]);
  assert.ok((await admitWrite(db, audience, fresh())).ok);
  const left = await pool.query("SELECT nonce FROM write_receipts WHERE nonce IN ($1,$2)", [retained, expired]);
  assert.deepEqual(left.rows, [{ nonce: retained }]);
  assert.deepEqual(await admitWrite(db, audience, fresh(seconds(), retained)), { ok: false, error: "replayed" });

  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [future.publicKey]);
    const flood = Array.from({ length: 12 }, () => admitWrite(db, audience, fresh()));
    assert.ok((await admitWrite(db, audience, independent())).ok);
    for (const result of await Promise.all(flood)) {
      assert.deepEqual(result, { ok: false, error: "rate_limited" });
    }
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
});

test("public queue authenticates before lookup and indexes only origin metadata",async t=>{
  const {app,pool}=await testPostgres(t);
  const path="/api/submit",repo="Example/New";
  const make=signer(audience,path,Buffer.from(JSON.stringify(repo)));
  const post=(s:ReturnType<typeof make>)=>submit(app,audience,new Request(audience+path,{method:"POST",
    headers:{"Content-Type":"application/json",Authorization:s.authorization},body:s.body.toString()}));
  const upstream=t.mock.method(globalThis,"fetch",async()=>Response.json({
    id:repo,sha:"b".repeat(40),gated:false,cardData:{license:"mit"},
    siblings:[{rfilename:"weights.gguf",size:42,blobId:"e".repeat(40),lfs:{size:42,sha256:"d".repeat(64)}}]}));
  const first=make();
  assert.equal((await post({...first,authorization:"bad"})).status,401);
  assert.equal((await post(first)).status,200);
  assert.equal((await post(first)).status,409);
  assert.equal((await post(make())).status,200);
  assert.equal((await post(make())).status,429);
  assert.equal((await post(signer(audience,path,Buffer.from(JSON.stringify("a/../b")))())).status,400);
  assert.equal(upstream.mock.callCount(),1);
  assert.deepEqual((await pool.query("select redistribution_allowed,format from models")).rows,[{redistribution_allowed:false,format:"gguf"}]);
  assert.equal((await pool.query("select count(*) n from nodes")).rows[0].n,"0");
  assert.equal((await pool.query("select sha256 from model_files")).rows[0].sha256,"d".repeat(64));
});
test("cache sizing includes keys and values and groups attention heads",()=>{
  assert.equal(memoryConfig({num_hidden_layers:32,num_attention_heads:32,num_key_value_heads:8,hidden_size:4096}).kvBytes,131072);
  assert.deepEqual(memoryConfig({num_attention_heads:0}),{});
});
