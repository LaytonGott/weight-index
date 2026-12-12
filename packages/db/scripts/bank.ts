import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { rangeDigest } from "../proof";
import {
  fileChecksums, modelFiles, modelSnapshots, verificationChallenges,
  type ModelFile, type NewVerificationChallenge,
} from "../schema";

// Reject device names, alternate data streams and aliases on every platform.
export function manifestParts(path: string) {
  const parts = path.split("/");
  for (const part of parts) {
    if (!part || /[\\:*?"<>|\p{Cc}]/u.test(part) || /[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)) {
      throw new Error("Unsafe manifest path");
    }
  }
  return parts;
}

// The operator supplies an isolated, read-only tree. Check each component and
// compare the opened handle with the validated entry before reading any bytes.
async function openOriginal(root: string, file: ModelFile) {
  let path = root;
  for (const part of manifestParts(file.path)) {
    if (!(await lstat(path)).isDirectory()) throw new Error("Unsafe directory");
    path = join(path, part);
  }
  const entry = await lstat(path, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n || entry.size !== BigInt(file.sizeBytes) ||
      await realpath(path) !== path) throw new Error("Invalid original");
  // Windows lacks O_NOFOLLOW. There we depend on the isolated read-only
  // directory, component checks, canonical paths and open-handle identity.
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.dev !== entry.dev || before.ino !== entry.ino ||
        before.size !== entry.size || before.nlink !== 1n || await realpath(path) !== path)
      throw new Error("Source changed during open");
    return { handle, before };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// Rejection sampling covers the full safe integer range without modulo bias.
export function randomOffset(size: number, length: number) {
  const count = BigInt(size - length) + 1n;
  const space = 1n << 64n;
  const cutoff = space - space % count;
  let value: bigint;
  do { value = randomBytes(8).readBigUInt64BE(); } while (value >= cutoff);
  return Number(value % count);
}

export function matches(actual: string, expected: string) {
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

export async function scan(root: string, file: ModelFile, depth: number, chunkSize: number, consume?: (chunk: Buffer) => void) {
  const size = file.sizeBytes;
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("Unsupported file size");
  const length = Math.min(size, 4096);
  const ranges = Array.from({ length: size ? depth : 0 }, () => ({
    size, offset: randomOffset(size, length), length, nonce: randomBytes(32).toString("hex"),
    bytes: Buffer.alloc(length),
  })).sort((a, b) => a.offset - b.offset);
  const sha = createHash("sha256");
  const git = file.isLfs ? null : createHash("sha1").update(`blob ${size}\0`);
  const { handle, before } = await openOriginal(root, file);
  try {
    const buffer = Buffer.allocUnsafe(chunkSize);
    let first = 0;
    for (let pos = 0; pos < size;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - pos), pos);
      if (!bytesRead) throw new Error("Short original");
      const chunk = buffer.subarray(0, bytesRead);
      const end = pos + bytesRead;
      sha.update(chunk);
      git?.update(chunk);
      consume?.(chunk);
      // Capture samples from the same stream as the full-file checksum.
      for (let i = first; i < ranges.length; i++) {
        const sample = ranges[i]!;
        if (sample.offset >= end) break;
        const start = Math.max(pos, sample.offset);
        const stop = Math.min(end, sample.offset + length);
        chunk.copy(sample.bytes, start - sample.offset, start - pos, stop - pos);
        if (sample.offset + length <= end) first = i + 1;
      }
      pos = end;
    }
    const after = await handle.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs || first !== ranges.length)
      throw new Error("Original changed during scan");
    const digest = sha.digest("hex");
    if ((file.isLfs && !file.sha256) || (file.sha256 && !matches(digest, file.sha256)) ||
        (git && (!file.gitBlobSha1 || !matches(git.digest("hex"), file.gitBlobSha1))))
      throw new Error("Original does not match sealed manifest");
    const proofs: NewVerificationChallenge[] = ranges.map(range => ({
      fileId: file.id, length, offset: range.offset, nonce: range.nonce,
      expectedDigest: rangeDigest(range, range.bytes),
      referenceSource: "precomputed", status: "banked",
    }));
    return { digest, proofs };
  } finally {
    await handle.close();
    for (const range of ranges) range.bytes.fill(0);
  }
}

/** Offline trusted operation. Only hashes and challenge metadata reach Postgres. */
export async function buildBank(db: NodePgDatabase, snapshotId: string, directory: string, depth = 500, chunkSize = 1 << 20) {
  if (!Number.isInteger(depth) || depth < 1 || depth > 500) throw new Error("Invalid bank depth");
  if (!Number.isInteger(chunkSize) || chunkSize < 1024 || chunkSize > 1 << 20) throw new Error("Invalid read size");
  if (!directory || !(await lstat(resolve(directory))).isDirectory()) throw new Error("Invalid root");
  const root = await realpath(directory);
  const files = await db.select({ file: modelFiles }).from(modelFiles)
    .innerJoin(modelSnapshots, eq(modelSnapshots.id, modelFiles.snapshotId))
    .where(and(eq(modelSnapshots.id, snapshotId), isNotNull(modelSnapshots.sealedAt)))
    .orderBy(modelFiles.path).limit(10001);
  const nonempty = files.filter(({ file }) => file.sizeBytes > 0).length;
  if (!nonempty) throw new Error("No eligible sealed snapshot");
  if (files.length > 10000 || nonempty * depth > 100000) throw new Error("Bank batch limit exceeded");
  const proofs: NewVerificationChallenge[] = [];
  const supplements: {fileId: string; sha256: string}[] = [];
  // Keep slow disk I/O outside a database transaction. Sealed files are immutable.
  for (const { file } of files) {
    const result = await scan(root, file, depth, chunkSize);
    proofs.push(...result.proofs);
    if (!file.sha256) supplements.push({ fileId: file.id, sha256: result.digest });
  }
  await publishBank(db,supplements,proofs);
  return { files: files.length, challenges: proofs.length };
}

export async function publishBank(db: NodePgDatabase, supplements: {fileId:string;sha256:string}[], proofs: NewVerificationChallenge[]) {
  await db.transaction(async tx => {
    for(let i=0;i<supplements.length;i+=500){
      const batch=supplements.slice(i,i+500);
      await tx.insert(fileChecksums).values(batch).onConflictDoNothing();
      const rows=await tx.select().from(fileChecksums).where(inArray(fileChecksums.fileId,batch.map(x=>x.fileId)));
      const known=new Map(rows.map(row=>[row.fileId,row.sha256]));
      for(const item of batch){
        const actual=known.get(item.fileId);
        if(!actual || !matches(item.sha256,actual))throw new Error("Conflicting trusted checksum");
      }
    }
    for (let i = 0; i < proofs.length; i += 500) {
      await tx.insert(verificationChallenges).values(proofs.slice(i, i + 500));
    }
  });
}
