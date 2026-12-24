import { createHash, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { reviewedLicense, sharingPolicy } from "../licenses";
import { openfaceName } from "../torrent-name";
import { fileChecksums, modelFiles, modelSnapshots } from "../schema";
import { manifestParts, scan } from "./bank";
import { LEFT_OUT, FileTree, dict, encode, hybridInfo, readMetainfo, sha, str, type Branch } from "./torrent";

const PIECE = 1024 * 1024;
const MAX_METADATA = 32 * 1024 * 1024;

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

async function originals(db:NodePgDatabase,id:string,directory:string,path:string) {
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
  const [terms]=await db.select({type:modelSnapshots.licenseType,name:modelSnapshots.licenseName,commit:modelSnapshots.hfCommitSha})
    .from(modelSnapshots).where(eq(modelSnapshots.id,id));
  if (!terms) throw new Error("Ineligible snapshot");
  // Check again from the sealed files. The importer decided earlier, maybe with an older list.
  if (sharingPolicy(terms.type,terms.name)!=="open" &&
    !reviewedLicense(terms.name,files.map(({file,extra})=>({...file,sha256:file.sha256??extra}))))
    throw new Error("Unreviewed license");
  return {repo,commit:terms.commit,root,supplied,files};
}

/** Publish a torrent other people already share. Local originals must rebuild its info
    dictionary exactly, so it can hold only the files of this pinned revision. */
export async function publishShared(db:NodePgDatabase,id:string,directory:string,path:string) {
  const {repo,commit,root,supplied,files}=await originals(db,id,directory,path);
  const {info,name:title,piece,trackers}=readMetainfo(supplied);
  // The name only picks which layout to rebuild. The comparison below decides.
  const openface=title===openfaceName(repo,commit);
  const known=new Map(files.map(row=>[row.file.path,row]));
  const names=new Set(files.map(row=>row.file.path.normalize("NFC").toLowerCase()));
  if (names.size!==files.length || files.every(row=>row.file.path===LEFT_OUT)) throw new Error("Ambiguous path");
  for (const {file} of files) if (manifestParts(file.path).length>128) throw new Error("Ambiguous path");
  const expected=await hybridInfo(repo,piece,files.map(({file})=>({path:file.path,size:file.sizeBytes})),async(name,consume)=>{
    const {file,extra}=known.get(name)!;
    const checksum=file.sha256??extra;
    if (!checksum) throw new Error("Unsupported manifest");
    const {digest}=await scan(root,file,0,PIECE,consume);
    if (!timingSafeEqual(Buffer.from(checksum,"hex"),Buffer.from(digest,"hex"))) throw new Error("Checksum mismatch");
  },openface ? commit : undefined);
  // Keep the description a sensible size for every torrent app.
  if (info.length>4*1024*1024) throw new Error("Metainfo too large");
  if (info.length!==expected.length || !timingSafeEqual(info,expected)) throw new Error("Unexpected metainfo");
  const v1=createHash("sha1").update(info).digest("hex");
  const result=await db.execute(sql`SELECT public.publish_shared_swarm(${id}::uuid,${sha(info).toString("hex")},
    ${v1},${piece}::int,${sql.param(trackers)}::text[],${openface ? "openface" : null}) AS done`);
  if (result.rows[0]?.done!==true) throw new Error("Policy changed or another swarm is published");
}

/** Publish our own trackerless v2 metainfo. */
export async function publishSwarm(db:NodePgDatabase,id:string,directory:string,path:string) {
  const {repo,root,supplied,files}=await originals(db,id,directory,path);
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
    const merkle=new FileTree(size,PIECE);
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
