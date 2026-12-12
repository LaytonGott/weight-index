import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { fileChecksums, modelFiles, modelSnapshots, verificationChallenges } from "../schema";
import { buildBank, manifestParts } from "./bank";
import { parseRevision, saveRevision } from "./huggingface";
import { testPostgres } from "./test-postgres";

test("manifest components cannot escape or select devices and streams", () => {
  for (const name of ["", "/root", "a/../b", "..", "./a", "a//b", "a/", "c:/test", "a\\b",
    "a:b", "a/COM1.txt", "NUL", "dir./file", "trailing ", "path\0", "con.exe"]) {
    assert.throws(() => manifestParts(name), /Unsafe manifest path/);
  }
  assert.deepEqual(manifestParts("sub/.gitattributes"), ["sub", ".gitattributes"]);
});

test("bank only publishes proofs from a complete authenticated local tree", { timeout: 90000 }, async t => {
  const { db, pool } = await testPostgres(t);
  const dir = await mkdtempDisposable(join(tmpdir(), "weight-bank-"));
  t.after(() => dir.remove());
  const source = new Map([
    ["a.txt", Buffer.from("trusted header")], ["empty", Buffer.alloc(0)],
    ["b.bin", Buffer.alloc(4096, 5)],
    ["z/part.bin", Buffer.from(Uint8Array.from({ length: 1048601 }, (_, i) => i % 251))],
  ]);
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const git = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const entry = { repo: "org/test", originCountry: "US" };
  const revision = parseRevision(entry, {
    id: entry.repo, sha: "d".repeat(40),
    siblings: [...source].map(([rfilename, bytes]) => ({
      rfilename, size: bytes.length, blobId: git(bytes),
      lfs: rfilename.endsWith(".bin") ? { sha256: sha256(bytes), size: bytes.length } : null,
    })),
  });
  await saveRevision(db, revision);
  const [snapshot] = await db.select().from(modelSnapshots);
  assert.ok(snapshot?.sealedAt);
  const root = join(dir.path, "snapshot");
  const outside = join(dir.path, "outside");
  await mkdir(root);
  await mkdir(outside);
  const bank = (depth = 3) => buildBank(db, snapshot.id, root, depth);
  await assert.rejects(buildBank(db, randomUUID(), root), /No eligible/);
  const [draft] = await db.insert(modelSnapshots).values({
    modelId: snapshot.modelId, hfCommitSha: "a".repeat(40),
  }).returning();
  assert.ok(draft);
  const empty = { snapshotId: draft.id, path: "empty", sizeBytes: 0, isLfs: false, gitBlobSha1: git(Buffer.alloc(0)) };
  await db.insert(modelFiles).values(empty);
  await assert.rejects(pool.query("UPDATE model_snapshots SET sealed_at=now() WHERE id=$1", [draft.id]), /empty snapshot/);
  const violates = (name: string) => (error: unknown) => error instanceof Error &&
    error.cause instanceof Error && "constraint" in error.cause && error.cause.constraint === name;
  await assert.rejects(db.insert(modelFiles).values({ ...empty, path: "bad", gitBlobSha1: null }),
    violates("model_files_non_lfs_identity"));
  await assert.rejects(db.insert(modelFiles).values({ ...empty, path: "bad", isLfs: true }),
    violates("model_files_lfs_has_sha256"));
  await db.insert(modelFiles).values({ ...empty, path: "unsealed", sizeBytes: 1 });
  await assert.rejects(buildBank(db, draft.id, root), /No eligible/);
  for (const depth of [0, -1, 1.5, 501]) await assert.rejects(bank(depth), /Invalid bank depth/);
  for (const [name, bytes] of source) {
    if (!name.includes("/")) await writeFile(join(root, name), bytes);
  }
  const large = source.get("z/part.bin")!;
  const original = join(outside, "part.bin");
  await writeFile(original, large);
  const z = join(root, "z");
  await assert.rejects(bank(), /ENOENT/);
  await symlink(outside, z, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(bank(), /Unsafe directory/);
  // Windows junctions exercise the final reparse point without developer mode.
  await symlink(process.platform === "win32" ? outside : original, join(root, "final"),
    process.platform === "win32" ? "junction" : "file");
  const [linked] = await db.insert(modelSnapshots).values({
    modelId: snapshot.modelId, hfCommitSha: "b".repeat(40),
  }).returning();
  assert.ok(linked);
  const blob = git(large);
  const aliases = Array.from({length: 201}, (_, i) => ({
    ...empty, snapshotId: linked.id, path: i === 0 ? "final" : "zz" + i,
    sizeBytes: large.length, gitBlobSha1: blob,
  }));
  await db.insert(modelFiles).values(aliases);
  await pool.query("UPDATE model_snapshots SET sealed_at=now() WHERE id=$1", [linked.id]);
  await assert.rejects(buildBank(db, linked.id, root), /Bank batch limit/);
  await assert.rejects(buildBank(db, linked.id, root, 1), /Invalid original/);
  const safe = join(dir.path, "clean");
  await mkdir(join(safe, "z"), { recursive: true });
  for (const [name, bytes] of source) await writeFile(join(safe, name), bytes);
  const run = (depth = 3) => buildBank(db, snapshot.id, safe, depth);
  const material = join(safe, "z/part.bin");
  await writeFile(material, large.subarray(1));
  await assert.rejects(run(), /Invalid original/);
  const damaged = Buffer.from(large);
  damaged[0] = 255;
  await writeFile(material, damaged);
  await assert.rejects(run(), /does not match/);
  await writeFile(material, large);
  const header = source.get("a.txt")!;
  await writeFile(join(safe,"a.txt"), Buffer.alloc(header.length));
  await assert.rejects(run(), /does not match/);
  await writeFile(join(safe,"a.txt"), header);
  assert.equal((await db.select().from(fileChecksums)).length, 0);
  assert.equal((await db.select().from(verificationChallenges)).length, 0);

  // Enforce an actual Postgres rejection in the second insert batch.
  const files = (await db.select().from(modelFiles)).filter(file => file.snapshotId === snapshot.id);
  const final = files.find(file => file.path === "z/part.bin")!;
  assert.match(final.id, /^[a-f0-9-]{36}$/);
  await pool.query(`ALTER TABLE verification_challenges ADD CONSTRAINT test_late_failure CHECK (file_id <> '${final.id}')`);
  await assert.rejects(run(250), error => error instanceof Error &&
    error.cause instanceof Error && error.cause.message.includes("test_late_failure"));
  assert.equal((await db.select().from(verificationChallenges)).length, 0);
  assert.equal((await db.select().from(fileChecksums)).length, 0);
  await pool.query("ALTER TABLE verification_challenges DROP CONSTRAINT test_late_failure");

  const client = await pool.connect();
  try {
    await client.query("SET ROLE weight_index_app");
    for (const statement of [
      "INSERT INTO verification_challenges DEFAULT VALUES",
      "INSERT INTO file_checksums DEFAULT VALUES",
      "UPDATE verification_challenges SET expected_digest=repeat('c',64)",
      "SELECT expected_digest FROM verification_challenges",
    ]) await assert.rejects(client.query(statement), { code: "42501" });
    await client.query("RESET ROLE");
    await client.query("SET ROLE weight_index_verifier");
    await assert.rejects(client.query("UPDATE model_files SET size_bytes=1"), { code: "42501" });
    // Every 4096-byte sample must span several real reads, regardless of offset.
    assert.deepEqual(await buildBank(drizzle(client), snapshot.id, safe, 3, 1024), { files: 4, challenges: 9 });
  } finally {
    client.release(true);
  }
  assert.deepEqual(await run(), { files: 4, challenges: 9 });
  const proofs = await db.select().from(verificationChallenges);
  assert.equal(proofs.length, 18);
  assert.equal(new Set(proofs.map(row => row.nonce)).size, 18);
  const offsets = proofs.filter(p => p.fileId === final.id).map(p => p.offset);
  assert.equal(offsets.length, 6);
  assert.ok(new Set(offsets).size > 1);
  for (const proof of proofs) {
    const file = files.find(item => item.id === proof.fileId)!;
    const bytes = source.get(file.path)!;
    assert.equal(proof.status, "banked");
    assert.equal(proof.referenceSource, "precomputed");
    assert.equal(proof.nodeId, null);
    assert.equal(proof.issuedAt, null);
    assert.equal(proof.length, Math.min(bytes.length, 4096));
    assert.ok(proof.length > 0 && proof.offset >= 0 && proof.offset + proof.length <= bytes.length);
    const selected = bytes.subarray(proof.offset, proof.offset + proof.length);
    assert.equal(proof.expectedDigest, sha256(Buffer.concat([Buffer.from(proof.nonce, "hex"), selected])));
  }
  const checksums = await db.select().from(fileChecksums);
  assert.equal(checksums.length, 2);
  for (const item of checksums) {
    const file = files.find(f => f.id === item.fileId)!;
    assert.equal(file.isLfs, false);
    assert.equal(item.sha256, sha256(source.get(file.path)!));
  }
  const [conflict] = await db.insert(modelSnapshots).values({
    modelId: snapshot.modelId, hfCommitSha: "c".repeat(40),
  }).returning();
  assert.ok(conflict);
  const [entryFile] = await db.insert(modelFiles).values({
    ...empty, snapshotId: conflict.id, path: "a.txt", sizeBytes: header.length, gitBlobSha1: git(header),
  }).returning();
  assert.ok(entryFile);
  await pool.query("UPDATE model_snapshots SET sealed_at=now() WHERE id=$1", [conflict.id]);
  await db.insert(fileChecksums).values({ fileId: entryFile.id, sha256: sha256(large) });
  await assert.rejects(buildBank(db, conflict.id, safe, 1), /Conflicting trusted checksum/);
  await link(material, join(dir.path, "alias"));
  await assert.rejects(run(), /Invalid original/);
  assert.equal((await db.select().from(verificationChallenges)).length, 18);
});
