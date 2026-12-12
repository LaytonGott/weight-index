import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempDisposable } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { nodeWrite } from "../api";
import { testPostgres } from "./test-postgres";
import { POST as registerRoute } from "../../../apps/web/app/api/nodes/register/route";
import { POST as capacityRoute } from "../../../apps/web/app/api/nodes/capacity/route";

const register = "/api/nodes/register";
const capacity = "/api/nodes/capacity";
const origin = "https://registry.example";
const run = promisify(execFile);

function identity() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  return (path: string, body: string) => {
    const ts = Math.floor(Date.now()/1000);
    const nonce = randomBytes(32).toString("hex");
    const hash = createHash("sha256").update(body).digest("hex");
    const message = ["weight-index/v2", origin, "POST", path, ts, nonce, hash].join("\n");
    const sig = sign(null, Buffer.from(message), privateKey).toString("hex");
    const authorization = `Ed25519 key=${key},ts=${ts},nonce=${nonce},sig=${sig}`;
    return new Request(origin + path, { method: "POST", body, headers: {
      "content-type": "application/json", authorization,
    } });
  };
}

test("Next routes fail closed without a configured audience", async () => {
  const previous = process.env.REGISTRY_ORIGIN;
  try {
    delete process.env.REGISTRY_ORIGIN;
    for (const route of [registerRoute, capacityRoute]) {
      const response = await route(new Request(origin, { method: "POST" }));
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await response.json(), { error: "service_unavailable", message: "service unavailable" });
    }
  } finally {
    if (previous !== undefined) process.env.REGISTRY_ORIGIN = previous;
  }
});

test("capacity belongs to a single active signing key", { timeout: 90000 }, async t => {
  const { db, pool } = await testPostgres(t);
  const owner = identity();
  const other = identity();
  const budget = '{"capacity_bytes":123}';
  const post = (request: Request, path: typeof register | typeof capacity = register) =>
    nodeWrite(db, origin, request, path);
  await assert.rejects(pool.query("INSERT INTO nodes(auth_method, github_handle) VALUES ('github','legacy')"), /protected registry/);
  assert.equal((await post(other(capacity, budget), capacity)).status, 401);
  assert.equal((await pool.query("SELECT * FROM write_receipts")).rowCount, 0);
  for (const invalid of ["{}", "null", "{", '{"capacity_bytes":123,"node_id":"other"}',
    '{"capacity_bytes":1,"capacity_bytes":2}', ...["0", "-1", "1.2", "9007199254740992", "1e9"]
      .map(value => '{"capacity_bytes":' + value + '}')]) {
    assert.equal((await post(owner(register, invalid))).status, 400);
  }
  assert.equal((await post(owner(register, "x".repeat(16385)))).status, 413);
  assert.equal((await post(owner(register + "?x=1", budget))).status, 400);
  for (const [name, value] of [["content-type","text/plain"],["content-encoding","gzip"]] as const) {
    const invalid = owner(register, budget);
    invalid.headers.set(name, value);
    assert.equal((await post(invalid)).status, 415);
  }
  assert.equal((await pool.query("SELECT * FROM write_receipts")).rowCount, 0);
  const forged = owner(register, budget);
  forged.headers.set("authorization", "GitHub legacy");
  assert.equal((await post(forged)).status, 401);
  const request = owner(register, budget);
  const replay = request.clone();
  const response = await post(request);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const created = await response.json();
  assert.deepEqual(Object.keys(created).sort(), ["auth_method","capacity_bytes","created_at","node_id"]);
  assert.equal(created.capacity_bytes, 123);
  assert.equal(created.auth_method, "ed25519");
  assert.equal((await (await post(replay)).json()).error, "replayed");
  assert.equal((await (await post(owner(register, '{"capacity_bytes":999}'))).json()).error, "already_registered");
  assert.deepEqual((await pool.query("SELECT registration FROM write_receipts")).rows, [{ registration: true }]);
  assert.equal((await post(other(register, budget))).status, 201);
  for (const invalid of ["-1","1.2","9007199254740992"]) {
    assert.equal((await post(owner(capacity, `{"capacity_bytes":${invalid}}`), capacity)).status, 400);
  }
  assert.equal((await post(other(capacity, JSON.stringify({ node_id: created.node_id, capacity_bytes: 99 })), capacity)).status, 400);
  assert.equal((await post(other(capacity, '{"capacity_bytes":0}'), capacity)).status, 200);
  const current = async () => (await pool.query("SELECT capacity_bytes FROM nodes WHERE id=$1", [created.node_id])).rows[0].capacity_bytes;
  assert.equal(await current(), "123");
  await assert.rejects(pool.query("UPDATE nodes SET capacity_bytes=-1"), /nodes_capacity_range/);
  await pool.query("UPDATE nodes SET status='retired' WHERE id=$1", [created.node_id]);
  assert.equal((await post(owner(register, budget))).status, 409);
  assert.equal((await pool.query("SELECT status FROM nodes WHERE id=$1",[created.node_id])).rows[0].status, "retired");
  assert.equal((await post(owner(capacity, '{"capacity_bytes":9}'), capacity)).status, 401);
  assert.equal(await current(), "123");
  const count = async () => (await pool.query("SELECT count(*)::int AS n FROM write_receipts WHERE registration")).rows[0].n;
  assert.equal(await count(), 2);
  assert.equal((await pool.query("SELECT * FROM write_receipts WHERE NOT registration")).rowCount, 5);
  await pool.query(`INSERT INTO write_receipts(public_key,nonce,registration)
    SELECT repeat('c',64), lpad(to_hex(i),64,'0'),true FROM generate_series(1,293) i`);
  assert.equal(await count(), 295);
  const attempts = await Promise.all(Array.from({length:20}, () => post(identity()(register, budget))));
  assert.equal(attempts.filter(r => r.status === 201).length, 5);
  assert.equal(attempts.filter(r => r.status === 429).length, 15);
  assert.equal(await count(), 300);
  assert.equal((await pool.query("SELECT id FROM nodes")).rowCount, 7);
  assert.equal((await post(identity()(register, budget))).status, 429);
  assert.equal((await post(other(capacity, budget), capacity)).status, 200);
});

test("compiled CLI registers and pauses over HTTP and refuses redirects", { timeout: 300000 }, async t => {
  const { stdout } = await run("cargo", ["build", "--locked", "--bin", "weight-index", "--message-format=json"],
    { maxBuffer: 16 * 1024 * 1024 });
  const executable = stdout.trim().split("\n").map(line => JSON.parse(line))
    .find(record => record.target?.name === "weight-index" && record.executable)?.executable;
  assert.equal(typeof executable, "string");
  const { db, pool } = await testPostgres(t);
  const dir = await mkdtempDisposable(join(tmpdir(), "weight-cli-"));
  t.after(() => dir.remove());
  let redirect = false;
  let requests = 0;
  const server = createServer((req, res) => {
    void handle().catch(error => {
      res.writeHead(500).end();
      t.diagnostic(String(error));
    });
    async function handle() {
      requests++;
      if (redirect) {
        res.writeHead(307, { location: "/redirected" }).end();
        return;
      }
      const path = req.url;
      assert.ok(path === register || path === capacity);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      assert.deepEqual(Object.keys(JSON.parse(body.toString())), ["capacity_bytes"]);
      const response = await nodeWrite(db, registry, new Request(registry + path, {
        method: req.method, body, headers: {
          authorization: req.headers.authorization!, "content-type": req.headers["content-type"]!,
        },
      }), path);
      res.writeHead(response.status, { "content-type": "application/json" }).end(await response.text());
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const registry = "http://127.0.0.1:" + address.port;
  const cli = (...args: string[]) => run(executable, ["--key", join(dir.path, "test.key"), ...args],
    { cwd: dir.path, timeout: 20000 });
  assert.match((await cli("init")).stdout, /^Public key [0-9a-f]{64}\s*$/);
  await assert.rejects(cli("init"), /Cannot create key/);
  await cli("register", "--registry", registry, "--bytes", "5000000000");
  assert.equal((await pool.query("SELECT capacity_bytes FROM nodes")).rows[0].capacity_bytes, "5000000000");
  await cli("capacity", "--registry", registry, "--bytes", "0");
  assert.equal((await pool.query("SELECT capacity_bytes FROM nodes")).rows[0].capacity_bytes, "0");
  redirect = true;
  await assert.rejects(cli("capacity", "--registry", registry, "--bytes", "9"));
  assert.equal(requests, 3);
});
