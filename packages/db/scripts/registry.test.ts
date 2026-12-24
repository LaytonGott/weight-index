import { canonical,labs } from "./discover";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { modelFiles, models, modelSnapshots } from "../schema";
import { reviewedLicense, reviewedTexts, sharingPolicy } from "../licenses";
import { publicRetrieval } from "../retrieval";
import { parseRevision, saveRevision, seeds } from "./huggingface";

const entry = { repo: "org/base", originCountry: "US" };
const file = { rfilename: "config.json", size: 42, blobId: "b".repeat(40) };
const weights = {
  rfilename: "dir/model.safetensors", size: 5_000_000_000,
  blobId: "c".repeat(40), lfs: { sha256: "d".repeat(64), size: 5_000_000_000 },
};
const payload = {
  id: entry.repo, sha: "a".repeat(40), cardData: { license: "apache-2.0" },
  siblings: [file, weights],
};

test("16 distinct seeds and trusted checksum provenance", () => {
  assert.equal(seeds.length, 16);
  assert.equal(new Set(seeds.map(seed => seed.repo.toLowerCase())).size, 16);
  const { model, files } = parseRevision(entry, payload);
  assert.equal(model.licenseType, "apache_2_0");
  assert.equal(files[0]?.sha256, null);
  assert.equal(files[0]?.gitBlobSha1, file.blobId);
  assert.equal(files[1]?.sha256, weights.lfs.sha256);
  assert.equal(files[1]?.sizeBytes, weights.size);
  assert.equal(parseRevision(entry, { ...payload, cardData: null }).model.licenseType, "unknown");
});

test("ungated LiquidAI snapshots with a custom license stay private for retrieval", () => {
  const liquid = seeds.find(seed => seed.repo === "LiquidAI/LFM3-1.7B");
  assert.ok(liquid);
  assert.equal(liquid.originCountry, "US");
  const card = { ...payload, id: liquid.repo, gated: false, tags: ["license:other"],
    cardData: { license: "other", license_name: "lfm1.0" } };
  const { model } = parseRevision(liquid, card);
  assert.equal(model.licenseName, "lfm1.0");
  assert.equal(model.redistributionAllowed, false);
  assert.throws(() => parseRevision(liquid, { ...card, id: liquid.repo + "-Base" }), /Repository mismatch/);
});

test("unusual license fields stay unknown and custom names are retained", () => {
  for (const cardData of [{ license: "other", license_name: "not a slug" }, { license: 1 }, {}]) {
    assert.equal(parseRevision(entry, { ...payload, cardData, tags: ["license:bad tag"] }).model.licenseType, "unknown");
  }
  for (const name of ["qwen", "deepseek"]) {
    const cardData = { license: "other", license_name: name };
    assert.equal(parseRevision(entry, { ...payload, cardData }).model.licenseType, name);
  }
  assert.throws(() => parseRevision({ ...entry, repo: "-org/base" }, { ...payload, id: "-org/base" }));
});

test("only explicit and unambiguous permissive licenses enable retrieval", () => {
  const allowed = (cardData: unknown, tags: string[] = []) =>
    parseRevision(entry, { ...payload, cardData, tags }).model.redistributionAllowed;
  for (const license of ["MIT", "apache-2.0", "bsd-2-clause", "bsd-3-clause"]) {
    assert.equal(allowed({ license }), true);
    assert.equal(allowed({}, ["license:" + license]), true);
  }
  for (const license of [undefined, "gemma", "llama3.1", "unknown", ["mit", "apache-2.0"]]) {
    assert.equal(allowed({ license }), false);
  }
  assert.equal(allowed({ license: "other", license_name: "mit" }), false);
  assert.equal(allowed({ license: "mit" }, ["license:gemma"]), false);
  assert.equal(parseRevision(entry, { ...payload, gated: "manual" }).model.redistributionAllowed, false);
});

test("reviewed license copies match their recorded hashes", async () => {
  for (const text of reviewedTexts) {
    const data = await readFile("../../apps/web/public" + text.copy);
    assert.equal(createHash("sha256").update(data).digest("hex"), text.sha256);
    assert.equal(createHash("sha1").update("blob " + data.length + "\0").update(data).digest("hex"), text.gitBlobSha1);
    assert.ok(text.limits.length);
  }
  assert.equal(new Set(reviewedTexts.map(text => text.sha256)).size, reviewedTexts.length);
});

test("a license with terms needs its exact reviewed text, not just its name", () => {
  const kimi = reviewedTexts.find(text => text.license === "kimi-k3")!;
  const card = { license: "other", license_name: "kimi-k3" };
  const listed = (blobId: string, rfilename = "LICENSE") => ({ rfilename, size: 3065, blobId });
  const allowed = (change: object, blob = kimi.gitBlobSha1, path = "LICENSE") => parseRevision(entry,
    { ...payload, tags: ["license:other"], cardData: card, siblings: [weights, listed(blob, path)], ...change }).model.redistributionAllowed;
  assert.equal(allowed({}), true);
  assert.equal(allowed({}, "f".repeat(40)), false);
  assert.equal(allowed({}, kimi.gitBlobSha1, "docs/LICENSE"), false);
  assert.equal(allowed({ siblings: [weights] }), false);
  assert.equal(allowed({ gated: "auto" }), false);
  assert.equal(allowed({ tags: ["license:mit"] }), false);
  // The right text under another name, and names whose terms nobody approved.
  for (const license_name of ["modified-mit", "mit", "gemma", "llama3.1", "lfm1.0"])
    assert.equal(allowed({ cardData: { license: "other", license_name } }), false);
  assert.equal(sharingPolicy("unknown", "kimi-k3"), "terms");
  assert.equal(sharingPolicy("mit", "MIT"), "open");
  for (const [type, name] of [["mit", "kimi-k3"], ["unknown", "mit"], ["llama_community", "llama3.1"], ["gemma", "gemma"], ["unknown", null]] as const)
    assert.equal(sharingPolicy(type, name), null);
  // A trusted SHA-256 wins over the Git hash.
  assert.equal(reviewedLicense("kimi-k3", [{ path: "LICENSE", sha256: "0".repeat(64), gitBlobSha1: kimi.gitBlobSha1 }]), undefined);
  assert.equal(reviewedLicense("Kimi-K3", [{ path: "LICENSE", sha256: kimi.sha256 }]), kimi);
  assert.equal(reviewedLicense("kimi-k3", [{ path: "LICENSE", sha256: null }]), undefined);
});

test("swarm metadata and opt-ins are bound to the eligible sealed revision", async t => {
  const client = new PGlite();
  t.after(() => client.close());
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: "./migrations" });
  const revision = parseRevision(entry, payload);
  await saveRevision(db, revision);
  const [snapshot] = await db.select().from(modelSnapshots);
  assert.ok(snapshot);
  const current = async () => {
    const [model] = await db.select().from(models);
    assert.ok(model);
    return model;
  };
  assert.deepEqual(publicRetrieval(await current(), snapshot, 0), {});
  await client.exec("INSERT INTO nodes(auth_method, ed25519_public_key) VALUES ('ed25519',repeat('a',64))");
  await client.exec("INSERT INTO node_backups(node_id,file_id) SELECT n.id,f.id FROM nodes n CROSS JOIN model_files f");
  const optIn = "UPDATE node_backups SET is_seeding=true";
  await assert.rejects(client.exec(optIn), /seeding unavailable/);
  await assert.rejects(client.exec("UPDATE models SET bt_v2_infohash='invalid'"), /models_infohash/);
  const publish = "UPDATE models SET bt_v2_infohash=repeat('b',64)";
  await client.exec(publish);
  await client.exec(optIn);
  await client.exec("UPDATE models SET active_seeders=1");
  await saveRevision(db, revision);
  const model = await current();
  const hash = "b".repeat(64);
  const live = (await client.query<{active_seeders:number}>("SELECT active_seeders FROM live_seeders")).rows[0]?.active_seeders ?? 0;
  assert.equal(model.activeSeeders,1);
  assert.equal(live,0);
  assert.equal(publicRetrieval(model,snapshot,live).active_seeders,0);
  assert.deepEqual(publicRetrieval(model, snapshot, 1), {
    bt_v2_infohash: hash, magnet_uri:"magnet:?xt=urn:btmh:1220"+hash, magnet: "magnet:?xt=urn:btmh:1220" + hash, active_seeders: 1,
  });
  assert.deepEqual(publicRetrieval({ ...model, redistributionAllowed: false }, snapshot, live), {});
  assert.deepEqual(publicRetrieval(model, { ...snapshot, sealedAt: null }, live), {});
  const next = { ...revision, commit: "e".repeat(40) };
  await saveRevision(db, next);
  assert.equal((await current()).btV2Infohash, null);
  assert.equal((await current()).activeSeeders, 0);
  assert.equal((await client.query("SELECT FROM node_backups WHERE is_seeding")).rows.length, 0);
  await client.exec(publish);
  assert.deepEqual(publicRetrieval(await current(), snapshot, 0), {});
  await saveRevision(db, parseRevision(entry, { ...payload, sha: next.commit, cardData: null }));
  assert.equal((await current()).redistributionAllowed, false);
  assert.equal((await current()).btV2Infohash, null);
  await assert.rejects(client.exec(publish), /missing matching sealed snapshot|models_infohash/);
  await assert.rejects(client.exec("UPDATE models SET redistribution_allowed=true"), /redistribution_license/);
});

test("invalid revisions fail before persistence", () => {
  for (const change of [
    { id: "org/other" }, { sha: "main" }, { siblings: [] }, { siblings: [file] },
    { siblings: [weights, weights] }, { siblings: [{ ...weights, size: 1 }] },
    { siblings: [{ ...weights, lfs: { size: weights.size } }] },
    { siblings: [weights, { ...file, rfilename: "../config" }] },
  ]) assert.throws(() => parseRevision(entry, { ...payload, ...change }));
});

test("migrations, atomic snapshots, range bounds and challenge lifecycle", async t => {
  const client = new PGlite();
  t.after(() => client.close());
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: "./migrations" });
  const revision = parseRevision(entry, payload);
  assert.equal(await saveRevision(db, revision), "sealed");
  assert.equal(await saveRevision(db, revision), "unchanged");
  const next = { ...revision, commit: "f".repeat(40) };
  await assert.rejects(saveRevision(db, { ...next, files: [...next.files, ...next.files] }));
  assert.equal((await db.select().from(modelSnapshots)).length, 1);
  await saveRevision(db, { ...next, model: { ...next.model, licenseType: "mit", licenseName: "mit" } });
  const snapshots = await db.select().from(modelSnapshots);
  assert.equal(snapshots.find(row => row.hfCommitSha === revision.commit)?.licenseType, "apache_2_0");
  assert.equal(snapshots.find(row => row.hfCommitSha === next.commit)?.licenseType, "mit");
  await assert.rejects(client.exec("UPDATE models SET hf_repo_id = 'other/repo'"), /protected registry/);
  await assert.rejects(client.exec("TRUNCATE model_snapshots CASCADE"), /protected registry/);
  const supplement = `INSERT INTO file_checksums(file_id,sha256)
    SELECT id,repeat('c',64) FROM model_files WHERE NOT is_lfs LIMIT 1`;
  await assert.rejects(client.exec(supplement.replace("NOT is_lfs", "is_lfs")), /ineligible file/);
  await client.exec(supplement);
  await assert.rejects(client.exec("DELETE FROM file_checksums"), /protected registry/);
  assert.equal((await db.select().from(models)).length, 1);
  assert.equal((await db.select().from(modelFiles)).length, 4);

  for (const query of [
    "UPDATE model_snapshots SET sealed_at = null",
    "DELETE FROM model_snapshots",
    "UPDATE model_files SET size_bytes = 1",
    "DELETE FROM model_files",
    `INSERT INTO model_files(snapshot_id,path,size_bytes,is_lfs,git_blob_sha1)
     SELECT id,'late',10,false,repeat('b',40) FROM model_snapshots`,
  ]) await assert.rejects(client.exec(query), /sealed snapshot/);

  await client.exec("INSERT INTO nodes(auth_method, ed25519_public_key) VALUES ('ed25519',repeat('b',64))");
  const count = async () => (await client.query<{ total: number }>(
    "SELECT sum(verified_backup_count)::int AS total FROM verified_backup_counts"
  )).rows[0]?.total;
  await client.exec(`INSERT INTO node_backups(node_id,file_id,status,last_passed_at)
    SELECT n.id,f.id,'verified',now() FROM nodes n CROSS JOIN model_files f`);
  assert.equal(await count(), 0);
  const issue = `INSERT INTO verification_challenges
    (file_id,node_id,"offset",length,nonce,expected_digest,reference_source,status,issued_at,expires_at)
    SELECT f.id,n.id,0,42,repeat('e',64),repeat('a',64),'origin_range','issued',now(),now()+interval '10 minutes'
    FROM model_files f CROSS JOIN nodes n WHERE f.path='config.json' ORDER BY f.snapshot_id LIMIT 1`;
  await assert.rejects(client.exec(issue.replace("0,42", "1,42")), /invalid challenge range/);
  await assert.rejects(client.exec(issue.replace("repeat('a',64),'origin_range'", "NULL,NULL")), /fail_closed/);
  await assert.rejects(client.exec(issue.replace("'issued'", "'unverifiable'")), /unverifiable_shape/);
  await client.exec(issue.replace("now(),now()", "'2000-01-01','2000-01-01'::timestamptz"));
  const pass = "UPDATE verification_challenges SET status='passed', response_digest=expected_digest WHERE status='issued'";
  await assert.rejects(client.exec(pass.replace(" WHERE", ", responded_at=issued_at WHERE")), /database sets/);
  await assert.rejects(client.exec("UPDATE verification_challenges SET status='expired'"), /still open/);
  await assert.rejects(client.exec(pass.replace("expected_digest", "repeat('b',64)")), /pass_matches/);
  await client.exec(pass);
  assert.equal(await count(), 0);
  await assert.rejects(client.exec(pass.split(" WHERE")[0]!), /invalid challenge transition/);
  await assert.rejects(client.exec(issue), /nonce_uq/);
  await client.exec(issue.replace("config.json", weights.rfilename).replace("0,42", "0,4096").replace("'e'", "'b'"));
  await client.exec(pass);
  assert.equal(await count(), 1);
  await assert.rejects(client.exec("DELETE FROM verification_challenges"), /protected registry/);
  await assert.rejects(client.exec("DELETE FROM nodes"), /foreign key/);
  await client.exec(issue.replace("'e'", "'c'"));
  assert.equal(await count(), 0);
});

test("only official publisher candidates, no adapters or quantized repacks",()=>{
 assert.equal(Object.keys(labs).length,13);
 assert.ok(canonical("Qwen/Qwen3-32B-Instruct","Qwen"));
 for(const name of ["fake/Qwen","Qwen/a/GGUF","Qwen/m-GGUF","Qwen/m-AWQ","Qwen/test","Qwen/a-LoRA","Qwen/adapter","Qwen/../b"])
   assert.equal(canonical(name,"Qwen"),false);
});

test("GGUF VRAM groups shards, excludes importance matrices and keeps gated builds private",()=>{
 const repo="lab/model-abliterated-GGUF";
 const siblings=["q4-00001-of-00002.gguf","q4-00002-of-00002.gguf","imatrix.gguf","MTP/dflash-model.gguf","mtp-model.gguf"].map(rfilename=>({...weights,rfilename}));
 const {model}=parseRevision({...entry,repo},{...payload,id:repo,siblings,gated:"manual"});
 assert.equal(model.format,"gguf");
 assert.equal(model.variantType,"uncensored");
 assert.equal(model.vramGbEstimate,12);
 assert.equal(model.redistributionAllowed,false);
});
