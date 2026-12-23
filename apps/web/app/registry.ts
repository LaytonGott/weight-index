import { z } from "zod";
import { sharingPolicy } from "@weight-index/db/licenses";
import { openfaceName, plainName } from "@weight-index/db/torrent-name";
import { useEffect, useState } from "react";

const count = z.int().nonnegative();
const size = z.string().regex(/^(0|[1-9][0-9]{0,49})$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const next_cursor = z.uuid().nullable();
export const stats = z.object({
  models: count, models_preserved: count, models_at_risk: count,
  snapshots_with_zero_verified_backups: count, verified_bytes: size,
  verified_backups: count, active_seeders: count, generated_at: z.iso.datetime(),
}).refine(s => s.models_preserved + s.snapshots_with_zero_verified_backups === s.models &&
  s.models_at_risk >= s.snapshots_with_zero_verified_backups && s.models_at_risk <= s.models)
  .transform(s => ({
    ...s,
    counts: {
      all: s.models,
      critical: s.snapshots_with_zero_verified_backups,
      at_risk: s.models_at_risk - s.snapshots_with_zero_verified_backups,
      healthy: s.models - s.models_at_risk,
    },
  }));
export type Stats = z.output<typeof stats>;
const snapshot = z.object({
  id: z.uuid(), hf_commit_sha: z.string().regex(/^[a-f0-9]{40}$/), sealed_at: z.iso.datetime(),
  total_bytes: size, file_count: count, files_missing_sha256: count, bank_ready:z.boolean().default(false), verified_backup_count: count,
  license_type: z.string(), license_name: z.string().nullable(),
  mirrors:z.array(z.string().url().startsWith("https:")).max(8).optional(),
  accept_license: z.literal(true).optional(),
  active_seeders: count.optional(), bt_v2_infohash: hash.optional(), magnet: z.string().optional(),
  swarm: z.object({
    bt_v1_infohash: z.string().regex(/^[0-9a-f]{40}$/), piece_length: count, magnet: z.string(), name: z.string().optional(),
    trackers: z.array(z.string().regex(/^(?:udp|https?):\/\/[a-z0-9.-]{1,200}(?::[0-9]{1,5})?\/announce$/)).max(4),
  }).optional(),
});
const model = z.object({
  kv_bytes:count.nullish(),max_context:count.nullish(),format:z.string().default("safetensors"), variant_type:z.string().default("base"),
  downloads:count.default(0), vram_gb_estimate:count.nullish(),
  id: z.uuid(), hf_repo_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/), publisher: z.string(), display_name: z.string(),
  risk: z.enum(["critical", "at_risk", "healthy"]), redistribution_allowed: z.boolean(),
  license_type: z.string(), snapshots: z.tuple([snapshot]),
});
const response = z.object({ models: z.array(model).max(100), next_cursor });

// The folder a torrent app uses for the files. An answer saved before names existed has the plain one.
const folder = (repo: string, s: z.output<typeof snapshot>) => s.swarm && (s.swarm.name ?? plainName(repo));

// The link must say exactly what the other fields say, and nothing more.
function described(repo: string, s: z.output<typeof snapshot>) {
  if (!s.swarm) return true;
  const name = folder(repo, s)!;
  return [plainName(repo), openfaceName(repo, s.hf_commit_sha)].includes(name) && s.swarm.magnet === "magnet:?xt=urn:btih:" + s.swarm.bt_v1_infohash + "&xt=urn:btmh:1220" + s.bt_v2_infohash +
    "&dn=" + name + s.swarm.trackers.map(url => "&tr=" + encodeURIComponent(url)).join("");
}

const policy = (m: z.output<typeof model>) =>
  sharingPolicy(m.snapshots[0].license_type, m.snapshots[0].license_name);

function retrieval(m: z.output<typeof model>) {
  const s = m.snapshots[0];
  const match = /^magnet:\?xt=urn:btmh:1220([a-f0-9]{64})$/.exec(s.magnet ?? "");
  return m.redistribution_allowed === true && m.license_type === s.license_type &&
    // A link with terms must say so, or a changed server could skip the agreement.
    policy(m) && (policy(m) === "terms") === (s.accept_license === true) &&
    match && match[1] === s.bt_v2_infohash && s.active_seeders !== undefined && described(m.hf_repo_id, s)
    ? s.swarm?.magnet ?? s.magnet : undefined;
}

// Keep the displayed catalog free of copyable retrieval data.
export const catalog = response.transform(page => ({
  next_cursor: page.next_cursor,
  models: page.models.map(m => {
    const { id, hf_commit_sha, file_count, files_missing_sha256, bank_ready, verified_backup_count,
      license_name, total_bytes, active_seeders } = m.snapshots[0];
    const snap=m.snapshots[0];
    const allowed=m.redistribution_allowed && snap.license_type===m.license_type ? policy(m) : null;
    const eligible=allowed==="open", terms=allowed==="terms";
    return {kv:m.kv_bytes,context:m.max_context,format:m.format,variant:m.variant_type,downloads:m.downloads,vram:m.vram_gb_estimate,eligible, terms, mirrors:eligible?snap.mirrors??[]:[], id, hf_commit_sha, file_count, files_missing_sha256, bank_ready, verified_backup_count,
      license_name, total_bytes, sealed: snap.sealed_at, seeders: retrieval(m) ? active_seeders : undefined,
      shared: !!snap.swarm && !!retrieval(m), folder: folder(m.hf_repo_id, snap),
      repo: m.hf_repo_id, title: m.display_name, publisher: m.publisher, risk: m.risk };
  }),
}));
export type Model = z.output<typeof catalog>["models"][number];
export const sharing = z.object({ snapshot_id: z.uuid(), sharing: count.nullable(), checked_at: z.iso.datetime() });
export const manifest = z.object({
  snapshot_id: z.uuid(), hf_repo_id: z.string(), hf_commit_sha: z.string(), next_cursor,
  files: z.array(z.object({
    file_id: z.uuid(), path: z.string(), size_bytes: size, sha256: hash.nullable(),
  })).max(100),
});

async function read<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal) {
  const result = await fetch(path, { cache: "no-store", redirect: "error", credentials: "omit",
    referrerPolicy: "no-referrer", signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
  if (!result.ok) throw new Error("Read failed");
  return schema.parse(await result.json());
}

export async function freshMagnet(pin: Model, signal: AbortSignal) {
  const page = await read("/api/models?snapshot_id=" + pin.id, response, signal);
  const m = page.models[0];
  if (!m || page.models.length !== 1 || page.next_cursor || m.hf_repo_id !== pin.repo ||
      m.snapshots[0].id !== pin.id || m.snapshots[0].hf_commit_sha !== pin.hf_commit_sha) return;
  return retrieval(m);
}

// Sort and total the whole result before slicing it into ten-row display pages.
// Only the public projection survives each read, never the raw response.
async function readCatalog(path: string, schema: typeof catalog, signal: AbortSignal) {
  const models: Model[] = [];
  let cursor: string | null = null;
  do {
    const page: z.output<typeof catalog> = await read(path + (cursor ? "&cursor=" + cursor : ""), schema, signal);
    if (page.next_cursor && (!page.models.length || (cursor && page.next_cursor <= cursor))) {
      throw new Error("Invalid catalog cursor");
    }
    models.push(...page.models);
    cursor = page.next_cursor;
  } while (cursor);
  return models;
}

export type ManifestFile = z.output<typeof manifest>["files"][number];

// Every file of one pinned revision, sorted by path. Fails closed on a page from another revision or a bad cursor.
export async function readManifest(pin: { id: string, repo: string, hf_commit_sha: string }, signal: AbortSignal) {
  const files: ManifestFile[] = [];
  let cursor: string | null = null;
  do {
    const page: z.output<typeof manifest> = await read("/api/manifest?snapshot_id=" + pin.id + "&limit=100" +
      (cursor ? "&cursor=" + cursor : ""), manifest, signal);
    if (page.snapshot_id !== pin.id || page.hf_repo_id !== pin.repo || page.hf_commit_sha !== pin.hf_commit_sha ||
      (page.next_cursor && (!page.files.length || (cursor && page.next_cursor <= cursor))) || files.length > 20000) {
      throw new Error("Invalid manifest");
    }
    files.push(...page.files);
    cursor = page.next_cursor;
  } while (cursor);
  return files.sort((a, b) => a.path.localeCompare(b.path, "en", { numeric: true }));
}

export function useCatalog(path: string, version: number) {
  return useRequest(path, catalog, version, false, readCatalog);
}

export function useRead<T>(path: string, schema: z.ZodType<T>, version: number, retainDuringRefresh = false) {
  return useRequest<T, z.ZodType<T>>(path, schema, version, retainDuringRefresh, read);
}

function useRequest<T, S>(path: string, schema: S, version: number, retainDuringRefresh: boolean,
  load: (path: string, schema: S, signal: AbortSignal) => Promise<T>) {
  const key = version + ":" + path;
  const [result, setResult] = useState<{ key: string, path:string, data?: T }>();
  useEffect(() => {
    const controller = new AbortController();
    load(path, schema, controller.signal).then(data => {
      if (!controller.signal.aborted) setResult({ key, path, data });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ key, path });
    });
    return () => controller.abort();
  }, [key, path, schema, load]);
  const refreshing = result?.key !== key;
  if (!result || (refreshing && !(retainDuringRefresh && result.path === path))) return null;
  return { ...result, refreshing };
}

export function bytes(value: string) {
  const amount = BigInt(value);
  const units = ["B", "KB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"];
  let unit = 0, scale = BigInt(1);
  while (amount >= scale * BigInt(1000) && unit < units.length - 1) {
    unit++;
    scale *= BigInt(1000);
  }
  const tenths = (amount * BigInt(10) + scale / BigInt(2)) / scale;
  return (tenths / BigInt(10)).toLocaleString("en-US") +
    (tenths % BigInt(10) ? "." + (tenths % BigInt(10)) : "") + " " + units[unit];
}

export function family(title:string){
  const name=title.toLowerCase().replace(/^(?:huihui-|heretic-|qwen_|google_|meta-llama_|unsloth_|bartowski_)+/,"")
    .replace(/(?:[-_.](?:gguf|uncensored|abliterated(?:-v?\d+)?|heretic|instruct|base|chat|it|bf16|fp8|unfiltered|qat))+$/,"");
  return name.replace(/^meta-llama-/,"llama-") || title.toLowerCase();
}
const hex=(data:ArrayBuffer)=>Array.from(new Uint8Array(data),b=>b.toString(16).padStart(2,"0")).join("");
export async function submitRepo(repo:string){
  const id=await crypto.subtle.generateKey("Ed25519",false,["sign","verify"]) as CryptoKeyPair;
  const key=hex(await crypto.subtle.exportKey("raw",id.publicKey));
  const ts=Math.floor(Date.now()/1000);
  const nonce=hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const body=JSON.stringify(repo),path="/api/submit";
  const encoder=new TextEncoder();
  const digest=hex(await crypto.subtle.digest("SHA-256",encoder.encode(body)));
  const message=["weight-index/v2",location.origin,"POST",path,ts,nonce,digest].join("\n");
  const sig=hex(await crypto.subtle.sign("Ed25519",id.privateKey,encoder.encode(message)));
  const result=await fetch(path,{method:"POST",body,credentials:"omit",redirect:"error",referrerPolicy:"no-referrer",
    headers:{"Content-Type":"application/json",Authorization:"Ed25519 key="+key+",ts="+ts+",nonce="+nonce+",sig="+sig}});
  return result.status;
}
