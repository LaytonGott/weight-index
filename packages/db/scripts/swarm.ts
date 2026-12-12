import { createHash, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { fileChecksums, modelFiles } from "../schema";
import { manifestParts, scan } from "./bank";

const BLOCK = 16 * 1024;
const PIECE = 64 * BLOCK;
const MAX_METADATA = 32 * 1024 * 1024;
const zero = Buffer.alloc(32);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const pair = (a: Buffer,b: Buffer) => createHash("sha256").update(a).update(b).digest();

// Binary carry, keeping at most one hash per level. A missing leaf is 32
// zero bytes. A missing subtree is the root of that many zero leaves.
class Tree {
  private levels: (Buffer | undefined)[] = [];
  count = 0;
  push(hash: Buffer) {
    let i = 0;
    while (this.levels[i]) {
      hash = pair(this.levels[i]!,hash);
      this.levels[i++] = undefined;
    }
    this.levels[i] = hash;
    this.count++;
  }
  finish(padding: Buffer, width = 2 ** Math.ceil(Math.log2(this.count))) {
    while (this.count < width) this.push(padding);
    return this.levels.at(-1)!;
  }
}

const pad = new Tree().finish(zero,64);
class FileTree {
  private block = Buffer.alloc(BLOCK);
  private filled = 0;
  private leaves = new Tree();
  private pieces = new Tree();
  private layer: Buffer;
  constructor(private size: number) {
    this.layer = Buffer.alloc(size>PIECE ? Math.ceil(size/PIECE)*32 : 0);
  }
  private piece() {
    const root = this.leaves.finish(zero,64);
    if (this.layer.length) root.copy(this.layer,this.pieces.count*32);
    this.pieces.push(root);
    this.leaves = new Tree();
  }
  consume(chunk: Buffer) {
    for (let pos=0; pos<chunk.length;) {
      const n = chunk.copy(this.block,this.filled,pos,pos+BLOCK-this.filled);
      pos += n;
      this.filled += n;
      if (this.filled===BLOCK) {
        this.leaves.push(sha(this.block));
        this.filled=0;
        if (this.leaves.count===64) this.piece();
      }
    }
  }
  finish() {
    if (this.filled) this.leaves.push(sha(this.block.subarray(0,this.filled)));
    if (this.size===0) return null;
    if (!this.pieces.count) return {root:this.leaves.finish(zero),layer:this.layer};
    if (this.leaves.count) this.piece();
    return {root:this.pieces.finish(pad),layer:this.layer};
  }
}

// Canonical bencoding. The accepted profile has no optional keys, URLs,
// tracker lists, symlinks, private flags, hybrid metadata or extra paths.
const str = (b:Buffer) => Buffer.concat([Buffer.from(b.length+":"),b]);
function dict(items:[Buffer,Buffer][]) {
  items.sort((a,b)=>Buffer.compare(a[0],b[0]));
  return Buffer.concat([Buffer.from("d"),...items.flatMap(([key,value])=>[str(key),value]),Buffer.from("e")]);
}
type Branch = Map<string, Branch | Buffer>;
function encode(branch:Branch):Buffer {
  return dict(Array.from(branch,([name,child])=>[Buffer.from(name),Buffer.isBuffer(child)?child:encode(child)]));
}

async function metadata(path:string) {
  const entry = await lstat(path,{bigint:true});
  if (!entry.isFile() || entry.nlink!==1n || entry.size>MAX_METADATA || entry.size<1n)
    throw new Error("Invalid metainfo file");
  const file = await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try {
    const opened=await file.stat({bigint:true});
    if (!opened.isFile() || opened.ino!==entry.ino || opened.dev!==entry.dev || opened.size!==entry.size)
      throw new Error("Changed metainfo");
    const data = Buffer.alloc(Number(entry.size));
    for (let i=0;i<data.length;) {
      const {bytesRead}=await file.read(data,i,data.length-i,i);
      if (!bytesRead) throw new Error("Short metainfo");
      i+=bytesRead;
    }
    const after=await file.stat({bigint:true});
    if (after.size!==entry.size || after.ctimeNs!==entry.ctimeNs) throw new Error("Changed metainfo");
    return data;
  } finally { await file.close(); }
}

export async function revokeSwarm(db:NodePgDatabase,id:string) {
  const result=await db.execute(sql`SELECT public.publish_swarm(${id}::uuid,NULL) AS done`);
  if (result.rows[0]?.done!==true) throw new Error("Ineligible snapshot");
}

export async function publishSwarm(db:NodePgDatabase,id:string,directory:string,path:string) {
  const policy=await db.execute(sql`SELECT hf_repo_id FROM public.publishable_snapshots WHERE snapshot_id=${id}::uuid`);
  const repo=policy.rows[0]?.hf_repo_id;
  if (typeof repo!=="string") throw new Error("Ineligible snapshot");
  if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid root");
  const root=await realpath(directory);
  const supplied=await metadata(path);
  const files=await db.select({file:modelFiles,extra:fileChecksums.sha256}).from(modelFiles)
    .leftJoin(fileChecksums,eq(fileChecksums.fileId,modelFiles.id))
    .where(eq(modelFiles.snapshotId,id)).limit(10001);
  if (!files.length || files.length>10000) throw new Error("Invalid file count");
  const tree:Branch=new Map();
  const layers=new Map<string,Buffer>();
  const names=new Set<string>();
  let total=0;
  for (const {file,extra} of files) {
    const parts=manifestParts(file.path);
    const folded=file.path.normalize("NFC").toLowerCase();
    if (parts.length>128 || names.has(folded)) throw new Error("Ambiguous path");
    names.add(folded);
    let branch=tree;
    for (const part of parts) {
      if (branch.has("")) throw new Error("File prefix");
      const next:Branch|Buffer=branch.get(part)??new Map();
      if (Buffer.isBuffer(next)) throw new Error("File prefix");
      branch.set(part,next);
      branch=next;
    }
    if (branch.size) throw new Error("File collision");
    const size=file.sizeBytes;
    const checksum=file.sha256??extra;
    total+=Math.ceil(size/PIECE)*32+Buffer.byteLength(file.path)+96;
    if (!Number.isSafeInteger(size) || total>MAX_METADATA || !checksum) throw new Error("Unsupported manifest");
    const merkle=new FileTree(size);
    const {digest}=await scan(root,file,0,PIECE,chunk=>merkle.consume(chunk));
    if (!timingSafeEqual(Buffer.from(checksum,"hex"),Buffer.from(digest,"hex"))) throw new Error("Checksum mismatch");
    const result=merkle.finish();
    const properties:Branch=new Map([["length",Buffer.from("i"+size+"e")]]);
    if (result) {
      properties.set("pieces root",str(result.root));
      if (result.layer.length) layers.set(result.root.toString("hex"),result.layer);
    }
    branch.set("",properties);
  }
  const name=repo.split("/")[1]!;
  manifestParts(name);
  const info=encode(new Map<string,Branch|Buffer>([
    ["file tree",tree],["meta version",Buffer.from("i2e")],
    ["name",str(Buffer.from(name))],["piece length",Buffer.from("i"+PIECE+"e")],
  ]));
  const expected=dict([[Buffer.from("info"),info],[Buffer.from("piece layers"),
    dict(Array.from(layers,([key,value])=>[Buffer.from(key,"hex"),str(value)]))]]);
  if (supplied.length!==expected.length || !timingSafeEqual(supplied,expected))
    throw new Error("Unexpected metainfo");
  const result=await db.execute(sql`SELECT public.publish_swarm(${id}::uuid,${sha(info).toString("hex")}) AS done`);
  if (result.rows[0]?.done!==true) throw new Error("Policy changed or another swarm is published");
}
