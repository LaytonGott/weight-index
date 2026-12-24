import { createHash } from "node:crypto";
import { openfaceName, plainName } from "../torrent-name";

// Shared pieces of the BEP 52 format. The hybrid layout must stay byte-for-byte
// identical to cli/src/torrent.rs. Both read fixtures/hybrid.json and fixtures/openface.json.
const BLOCK = 16 * 1024;
const zero = Buffer.alloc(32);
export const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const pair = (a: Buffer,b: Buffer) => createHash("sha256").update(a).update(b).digest();

/** Git settings only. Torrents with a plain name leave this one file out. */
export const LEFT_OUT = ".gitattributes";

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

export class FileTree {
  private block = Buffer.alloc(BLOCK);
  private filled = 0;
  private leaves = new Tree();
  private pieces = new Tree();
  private layer: Buffer;
  private width: number;
  constructor(private size: number, piece: number) {
    this.width = piece/BLOCK;
    this.layer = Buffer.alloc(size>piece ? Math.ceil(size/piece)*32 : 0);
  }
  private piece() {
    const root = this.leaves.finish(zero,this.width);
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
        if (this.leaves.count===this.width) this.piece();
      }
    }
  }
  finish() {
    if (this.filled) this.leaves.push(sha(this.block.subarray(0,this.filled)));
    if (this.size===0) return null;
    if (!this.pieces.count) return {root:this.leaves.finish(zero),layer:this.layer};
    if (this.leaves.count) this.piece();
    return {root:this.pieces.finish(new Tree().finish(zero,this.width)),layer:this.layer};
  }
}

// Canonical bencoding.
export const str = (b:Buffer) => Buffer.concat([Buffer.from(b.length+":"),b]);
export function dict(items:[Buffer,Buffer][]) {
  items.sort((a,b)=>Buffer.compare(a[0],b[0]));
  return Buffer.concat([Buffer.from("d"),...items.flatMap(([key,value])=>[str(key),value]),Buffer.from("e")]);
}
export type Branch = Map<string, Branch | Buffer>;
export function encode(branch:Branch):Buffer {
  return dict(Array.from(branch,([name,child])=>[Buffer.from(name),Buffer.isBuffer(child)?child:encode(child)]));
}

// SHA-1 pieces for clients that only know the first version of the format.
// Every file starts on a new piece, with zeros filling the gap before it.
export class V1Pieces {
  private hash = createHash("sha1");
  private filled = 0;
  readonly pieces: Buffer[] = [];
  constructor(private piece: number) {}
  consume(chunk: Buffer) {
    for (let pos=0; pos<chunk.length;) {
      const part = chunk.subarray(pos,pos+this.piece-this.filled);
      this.hash.update(part);
      pos += part.length;
      this.filled += part.length;
      if (this.filled===this.piece) this.next();
    }
  }
  private next() {
    this.pieces.push(this.hash.digest());
    this.hash = createHash("sha1");
    this.filled = 0;
  }
  /** Returns how many zeros were added. */
  pad() {
    if (!this.filled) return 0;
    const size = this.piece-this.filled;
    this.consume(Buffer.alloc(size));
    return size;
  }
  /** Closes the last piece without adding zeros. */
  end() { if (this.filled) this.next(); }
}

// The order files are written in: by the bytes of each path component.
const order = (path:string) => Buffer.from(path.replaceAll("/","\0"));

export type Read = (path:string,consume:(chunk:Buffer)=>void) => Promise<void>;
/** Hashes copied out of a torrent instead of computed from files. */
export type Claimed = {root:(path:string)=>Buffer|undefined,pieces:Buffer};

/** The info dictionary people already share: v1 and v2 together, 8 MiB pieces in most cases.
    With a commit it follows the OpenFace 1.0 convention: every file, the revision in the name,
    and padding only between files. Given claimed hashes instead of a reader, it proves nothing about
    contents: the result equals the torrent only if everything else in it is exactly this layout. */
export async function hybridInfo(repo:string,piece:number,files:{path:string,size:number}[],source:Read|Claimed,commit?:string) {
  if (!Number.isInteger(Math.log2(piece)) || piece<2**20 || piece>2**26) throw new Error("Unsupported piece size");
  type Folder = Map<string,Folder|number>;
  const root:Folder = new Map();
  for (const {path,size} of files) {
    if (path===LEFT_OUT && !commit) continue;
    const parts = path.split("/"), name = parts.pop()!;
    let folder = root;
    for (const part of parts) {
      const next = folder.get(part)??new Map();
      if (typeof next==="number") throw new Error("File prefix");
      folder.set(part,next);
      folder = next;
    }
    if (folder.has(name)) throw new Error("File collision");
    folder.set(name,size);
  }
  const last = files.filter(file=>file.size>0).map(file=>file.path)
    .sort((a,b)=>Buffer.compare(order(a),order(b))).at(-1);
  const v1 = new V1Pieces(piece);
  const list:Buffer[] = [];
  let count = 0, total = 0;
  const entry = (size:number,path:string[],pad=false) => list.push(dict([
    ...(pad ? [[Buffer.from("attr"),str(Buffer.from("p"))] as [Buffer,Buffer]] : []),
    [Buffer.from("length"),Buffer.from("i"+size+"e")],
    [Buffer.from("path"),Buffer.concat([Buffer.from("l"),...path.map(p=>str(Buffer.from(p))),Buffer.from("e")])],
  ]));
  async function walk(folder:Folder,path:string[]):Promise<Branch> {
    const out:Branch = new Map();
    const names = Array.from(folder.keys()).sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)));
    for (const name of names) {
      const child = folder.get(name)!, full = [...path,name];
      if (typeof child!=="number") { out.set(name,await walk(child,full)); continue; }
      const properties:Branch = new Map([["length",Buffer.from("i"+child+"e")]]);
      let root:Buffer|undefined;
      if (typeof source==="function") {
        const tree = new FileTree(child,piece);
        await source(full.join("/"),chunk=>{ tree.consume(chunk); v1.consume(chunk); });
        root = tree.finish()?.root;
      } else if (child) {
        root = source.root(full.join("/"));
        if (!root) throw new Error("Unexpected metainfo");
      }
      if (root) properties.set("pieces root",str(root));
      out.set(name,new Map([["",properties]]));
      entry(child,full);
      count++;
      total += Math.ceil(child/piece);
      const end = commit && full.join("/")===last;
      if (end) v1.end();
      v1.pad();
      const padding = end ? 0 : (piece-child%piece)%piece;
      if (padding) entry(padding,[".pad",commit ? String(padding) : count+"-"+padding],true);
    }
    return out;
  }
  const tree = await walk(root,[]);
  const pieces = typeof source==="function" ? Buffer.concat(v1.pieces) : source.pieces;
  if (pieces.length!==total*20) throw new Error("Unexpected metainfo");
  return encode(new Map<string,Branch|Buffer>([
    ["file tree",tree],["files",Buffer.concat([Buffer.from("l"),...list,Buffer.from("e")])],
    ["meta version",Buffer.from("i2e")],["name",str(Buffer.from(commit ? openfaceName(repo,commit) : plainName(repo)))],
    ["piece length",Buffer.from("i"+piece+"e")],["pieces",str(pieces)],
  ]));
}

const TRACKER = /^(?:udp|https?):\/\/(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}(?::[0-9]{1,5})?\/announce$/;

// A small strict reader for files made by others. It returns the exact bytes of
// the info dictionary, its name, piece size, usable tracker addresses and the hashes it claims.
export function readMetainfo(data:Buffer) {
  type Value = Buffer | number | Value[] | Map<string,Value>;
  let at = 0, info:Buffer|undefined;
  const bad = () => new Error("Invalid metainfo");
  function number(end:number) {
    const stop = data.indexOf(end,at), raw = data.toString("latin1",at,stop);
    if (stop<0 || !/^(?:0|[1-9][0-9]{0,15})$/.test(raw)) throw bad();
    at = stop+1;
    return Number(raw);
  }
  function value(depth:number):Value {
    if (depth>130) throw bad();
    const tag = data[at];
    if (tag===0x69) { at++; return number(0x65); }
    if (tag===0x6c || tag===0x64) {
      at++;
      const list:Value[] = [], map = new Map<string,Value>();
      while (data[at]!==0x65) {
        if (at>=data.length) throw bad();
        if (tag===0x6c) { list.push(value(depth+1)); continue; }
        const key = value(depth+1);
        if (!Buffer.isBuffer(key) || map.has(key.toString("latin1"))) throw bad();
        const start = at, name = key.toString("latin1");
        map.set(name,value(depth+1));
        if (!depth && name==="info") info = data.subarray(start,at);
      }
      at++;
      return tag===0x6c ? list : map;
    }
    const length = number(0x3a), text = data.subarray(at,at+length);
    if (text.length!==length) throw bad();
    at += length;
    return text;
  }
  const top = value(0);
  const parsed = top instanceof Map ? top.get("info") : undefined;
  const piece = parsed instanceof Map ? parsed.get("piece length") : undefined;
  const name = parsed instanceof Map ? parsed.get("name") : undefined;
  if (!(top instanceof Map) || at!==data.length || !info || typeof piece!=="number" || !Buffer.isBuffer(name)) throw bad();
  const urls = [top.get("announce"),top.get("announce-list")].flat(2)
    .filter(url=>Buffer.isBuffer(url)).map(url=>url.toString("latin1")).filter(url=>TRACKER.test(url));
  const pieces = parsed instanceof Map ? parsed.get("pieces") : undefined;
  const claimed:Claimed = {pieces:Buffer.isBuffer(pieces) ? pieces : Buffer.alloc(0),root(path) {
    let found = parsed instanceof Map ? parsed.get("file tree") : undefined;
    for (const part of [...path.split("/"),"","pieces root"])
      found = found instanceof Map ? found.get(Buffer.from(part).toString("latin1")) : undefined;
    return Buffer.isBuffer(found) && found.length===32 ? found : undefined;
  }};
  return {info,name:name.toString(),piece,trackers:Array.from(new Set(urls)).slice(0,4),claimed};
}
