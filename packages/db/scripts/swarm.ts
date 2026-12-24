import { createHash, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { reviewedLicense, sharingPolicy } from "../licenses";
import { openfaceName } from "../torrent-name";
import { fileChecksums, modelFiles, modelSnapshots } from "../schema";
import { manifestParts, scan } from "./bank";
import { LEFT_OUT, FileTree, dict, encode, hybridInfo, readMetainfo, sha, str, type Branch } from "./torrent";

const PIECE = 1024 * 1024;
const MAX_METADATA = 32 * 1024 * 1024;
const MAX_INFO = 4 * 1024 * 1024;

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

async function eligible(db:NodePgDatabase,id:string,path:string) {
  const policy=await db.execute(sql`SELECT hf_repo_id FROM public.publishable_snapshots WHERE snapshot_id=${id}::uuid`);
  const repo=policy.rows[0]?.hf_repo_id;
  if (typeof repo!=="string") throw new Error("Ineligible snapshot");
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
  return {repo,commit:terms.commit,supplied,files};
}
type Row=Awaited<ReturnType<typeof eligible>>["files"][number];
const trusted=({file,extra}:Row)=>{
  const checksum=file.sha256??extra;
  if (!checksum) throw new Error("Unsupported manifest");
  return Buffer.from(checksum,"hex");
};

async function originals(db:NodePgDatabase,id:string,directory:string,path:string) {
  if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid root");
  return {...await eligible(db,id,path),root:await realpath(directory)};
}

function checkPaths(files:Row[]) {
  const names=new Set(files.map(row=>row.file.path.normalize("NFC").toLowerCase()));
  if (names.size!==files.length || files.every(row=>row.file.path===LEFT_OUT)) throw new Error("Ambiguous path");
  for (const {file} of files) if (manifestParts(file.path).length>128) throw new Error("Ambiguous path");
}

async function list(db:NodePgDatabase,id:string,info:Buffer,piece:number,trackers:string[],openface:boolean) {
  const v1=createHash("sha1").update(info).digest("hex");
  const result=await db.execute(sql`SELECT public.publish_shared_swarm(${id}::uuid,${sha(info).toString("hex")},
    ${v1},${piece}::int,${sql.param(trackers)}::text[],${openface ? "openface" : null}) AS done`);
  if (result.rows[0]?.done!==true) throw new Error("Policy changed or another swarm is published");
}

/** Publish a torrent other people already share. Local originals must rebuild its info
    dictionary exactly, so it can hold only the files of this pinned revision. */
export async function publishShared(db:NodePgDatabase,id:string,directory:string,path:string) {
  const {repo,commit,root,supplied,files}=await originals(db,id,directory,path);
  const {info,name:title,piece,trackers}=readMetainfo(supplied);
  // The name only picks which layout to rebuild. The comparison below decides.
  const openface=title===openfaceName(repo,commit);
  const known=new Map(files.map(row=>[row.file.path,row]));
  checkPaths(files);
  const expected=await hybridInfo(repo,piece,files.map(({file})=>({path:file.path,size:file.sizeBytes})),async(name,consume)=>{
    const row=known.get(name)!,checksum=trusted(row);
    const {digest}=await scan(root,row.file,0,PIECE,consume);
    if (!timingSafeEqual(checksum,Buffer.from(digest,"hex"))) throw new Error("Checksum mismatch");
  },openface ? commit : undefined);
  // Keep the description a sensible size for every torrent app.
  if (info.length>MAX_INFO) throw new Error("Metainfo too large");
  if (info.length!==expected.length || !timingSafeEqual(info,expected)) throw new Error("Unexpected metainfo");
  await list(db,id,info,piece,trackers,openface);
}

async function openfaceTorrent(db:NodePgDatabase,id:string,path:string) {
  const {repo,commit,supplied,files}=await eligible(db,id,path);
  const {info,name,piece,trackers,claimed}=readMetainfo(supplied);
  checkPaths(files);
  if (name!==openfaceName(repo,commit)) throw new Error("Unsupported layout");
  if (info.length>MAX_INFO) throw new Error("Metainfo too large");
  files.forEach(trusted);
  // Everything except the hashes is checked here, against our own file list. The other computer
  // is needed only to say whether those hashes belong to the real files.
  const expected=await hybridInfo(repo,piece,files.map(({file})=>({path:file.path,size:file.sizeBytes})),claimed,commit);
  if (info.length!==expected.length || !timingSafeEqual(info,expected)) throw new Error("Unexpected metainfo");
  return {repo,commit,info,piece,trackers,files};
}

/** The work order for remote_check.py: which public files to read, without the answers we expect. */
export async function remoteJob(db:NodePgDatabase,id:string,path:string) {
  const {repo,commit,piece,files}=await openfaceTorrent(db,id,path);
  return {repo,commit,piece,files:files.map(({file})=>({path:file.path,size:file.sizeBytes}))};
}

const hex=(length:number)=>z.string().regex(new RegExp("^[0-9a-f]{"+length+"}$"));
const report=z.strictObject({
  repo:z.string(),commit:hex(40),piece:z.int(),v1:hex(40),v2:hex(64),
  files:z.array(z.strictObject({path:z.string(),size:z.int().min(0),sha256:hex(64)})).max(10000),
});

/** Publish a torrent other people already share, from the output of remote_check.py. The operator
    trusts that computer to have read the real files. Every checksum it computed must match ours,
    and the description it rebuilt must be the supplied one. */
export async function publishChecked(db:NodePgDatabase,id:string,output:string,path:string) {
  const {repo,commit,info,piece,trackers,files}=await openfaceTorrent(db,id,path);
  const lines=(await metadata(output)).toString().split(/\r?\n/).filter(line=>line.startsWith("RESULT "));
  if (lines.length!==1) throw new Error("Expected one result");
  const found=report.parse(JSON.parse(lines[0]!.slice(7)));
  if (found.repo!==repo || found.commit!==commit || found.piece!==piece) throw new Error("Result is for something else");
  const seen=new Map(found.files.map(file=>[file.path,file]));
  if (seen.size!==found.files.length || seen.size!==files.length) throw new Error("Unexpected files");
  for (const row of files) {
    const file=seen.get(row.file.path);
    if (!file || file.size!==row.file.sizeBytes) throw new Error("Unexpected files");
    if (!timingSafeEqual(trusted(row),Buffer.from(file.sha256,"hex"))) throw new Error("Checksum mismatch");
  }
  if (!timingSafeEqual(sha(info),Buffer.from(found.v2,"hex")) ||
      !timingSafeEqual(createHash("sha1").update(info).digest(),Buffer.from(found.v1,"hex"))) throw new Error("Unexpected metainfo");
  await list(db,id,info,piece,trackers,true);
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
