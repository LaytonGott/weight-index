import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { database, failure } from "./api";
import { publicRetrieval } from "./retrieval";
import { licenseType } from "./schema";

type Endpoint = "model" | "models" | "manifest" | "stats";
const page = {
  limit: z.string().regex(/^(?:[1-9][0-9]?|100)$/).optional().transform(s => Number(s ?? 25)),
  cursor: z.uuid().optional(),
};
const filters = z.strictObject({
  ...page,
  snapshot_id: z.uuid().optional(),
  q: z.string().regex(/^[A-Za-z0-9._/-]{1,96}$/).optional(),
  origin_country: z.string().regex(/^[A-Z]{2}$/).optional(),
  license_type: z.enum(licenseType.enumValues).optional(),
  risk: z.enum(["critical","at_risk","healthy"]).optional(),
});
const manifest = z.strictObject({ ...page, snapshot_id: z.uuid() });
const headers = { "Cache-Control": "no-store" };
const invalid = () => failure(400, "invalid_query");

// A single statement gives policy, evidence and metadata the same MVCC snapshot.
// Aggregate in numeric precision and cross the JSON boundary as decimal text.
const current = sql`
  FROM models m JOIN model_snapshots s ON s.model_id=m.id
    AND s.hf_commit_sha=m.current_hf_commit_sha AND s.sealed_at IS NOT NULL`;
// Compute backup counts once per statement. Joined directly, the planner can
// rerun the whole view for every catalog row (about 6 s per page in production).
const catalog = sql`
  WITH vbc AS MATERIALIZED (SELECT snapshot_id,verified_backup_count,bank_ready FROM verified_backup_counts)
  SELECT m.id,m.kv_bytes,m.max_context,m.format,m.variant_type,m.downloads,m.vram_gb_estimate,m.hf_repo_id,m.display_name,m.publisher,m.origin_country,
    m.license_type,m.license_name,s.id AS snapshot_id,s.hf_commit_sha,s.sealed_at,
    s.license_type AS snapshot_license,coalesce(s.license_name,case when not m.redistribution_allowed then m.license_name end) AS snapshot_name,s.origin_country AS snapshot_country,
    (m.redistribution_allowed AND s.license_type=m.license_type AND s.license_name IS NOT DISTINCT FROM m.license_name) AS allowed,
    m.bt_v2_infohash,m.bt_v1_infohash,m.bt_piece_length,m.bt_trackers,m.bt_layout,coalesce(live.active_seeders,0) AS active_seeders,
    v.verified_backup_count::int AS copies,
    CASE WHEN v.verified_backup_count=0 THEN 'critical'
         WHEN v.verified_backup_count<3 THEN 'at_risk' ELSE 'healthy' END AS risk,
    f.files,f.bytes,f.missing,v.bank_ready,
    ARRAY(SELECT DISTINCT a.mirror_url FROM active_mirrors a WHERE a.snapshot_id=s.id ORDER BY a.mirror_url LIMIT 8) AS mirrors
  ${current}
  LEFT JOIN live_seeders live ON live.snapshot_id=s.id
  JOIN vbc v ON v.snapshot_id=s.id
  JOIN LATERAL (
    SELECT count(*)::int AS files,sum(mf.size_bytes) AS bytes,
      count(*) FILTER (WHERE coalesce(mf.sha256,c.sha256) IS NULL)::int AS missing
    FROM model_files mf LEFT JOIN file_checksums c ON c.file_id=mf.id
    WHERE mf.snapshot_id=s.id
  ) f ON f.bytes>0`;

const license = z.enum(licenseType.enumValues);
const timestamp = z.string().pipe(z.coerce.date());
const modelRow = z.object({
  kv_bytes:z.int().nullable(),max_context:z.int().nullable(),format:z.string(),variant_type:z.string(),downloads:z.coerce.number().int().nonnegative(),vram_gb_estimate:z.int().nullable(),
  id:z.uuid(), hf_repo_id:z.string(), display_name:z.string(), publisher:z.string(),
  origin_country:z.string().nullable(), license_type:license, license_name:z.string().nullable(),
  snapshot_id:z.uuid(), hf_commit_sha:z.string(), sealed_at:timestamp,
  snapshot_license:license, snapshot_name:z.string().nullable(), snapshot_country:z.string().nullable(),
  allowed:z.boolean(), bt_v2_infohash:z.string().nullable(), bt_v1_infohash:z.string().nullable(),
  bt_piece_length:z.int().nullable(), bt_trackers:z.array(z.string()).nullable(), bt_layout:z.string().nullable(), active_seeders:z.int().nonnegative(),
  copies:z.int().nonnegative(), risk:z.enum(["critical","at_risk","healthy"]),
  mirrors:z.array(z.string()), files:z.int(), bytes:z.string().regex(/^[0-9]+$/), missing:z.int(), bank_ready:z.boolean(),
});

async function listModels(db: NodePgDatabase, p: z.output<typeof filters>,id?:string) {
  const clauses = [sql`true`];
  if(id) clauses.push(sql`id = ${id}::uuid`);
  if (p.cursor) clauses.push(sql`id > ${p.cursor}::uuid`);
  if (p.snapshot_id) clauses.push(sql`snapshot_id = ${p.snapshot_id}::uuid`);
  if (p.q) clauses.push(sql`strpos(lower(hf_repo_id),lower(${p.q})) > 0`);
  if (p.origin_country) clauses.push(sql`origin_country = ${p.origin_country}`);
  if (p.license_type) clauses.push(sql`license_type = ${p.license_type}`);
  if (p.risk) clauses.push(sql`risk = ${p.risk}`);
  const {rows} = await db.execute(sql`SELECT * FROM (${catalog}) catalog
    WHERE ${sql.join(clauses,sql` AND `)} ORDER BY id LIMIT ${p.limit+1}`);
  const models = rows.slice(0,p.limit).map(raw => {
    const r = modelRow.parse(raw);
    const retrieval = publicRetrieval({
      id:r.id, redistributionAllowed:r.allowed, currentHfCommitSha:r.hf_commit_sha,
      licenseName:r.license_name, licenseType:r.license_type,
      hfRepoId:r.hf_repo_id, btV2Infohash:r.bt_v2_infohash, btV1Infohash:r.bt_v1_infohash,
      btPieceLength:r.bt_piece_length, btTrackers:r.bt_trackers, btLayout:r.bt_layout,
    }, {
      modelId:r.id, hfCommitSha:r.hf_commit_sha, sealedAt:r.sealed_at,
      licenseName:r.snapshot_name, licenseType:r.snapshot_license,
    }, r.active_seeders,r.mirrors);
    return {
      kv_bytes:r.kv_bytes,max_context:r.max_context,format:r.format,variant_type:r.variant_type,downloads:r.downloads,vram_gb_estimate:r.vram_gb_estimate,
      id:r.id, hf_repo_id:r.hf_repo_id, display_name:r.display_name, publisher:r.publisher,
      origin_country:r.origin_country, license_type:r.license_type, redistribution_allowed:r.allowed,
      risk:r.risk, snapshots:[{
        id:r.snapshot_id, hf_commit_sha:r.hf_commit_sha, sealed_at:r.sealed_at,
        license_type:r.snapshot_license, license_name:r.snapshot_name, origin_country:r.snapshot_country,
        file_count:r.files, total_bytes:r.bytes, files_missing_sha256:r.missing, bank_ready:r.bank_ready,
        verified_backup_count:r.copies, ...retrieval,
      }],
    };
  });
  if(id) return models.length ? Response.json(models[0],{headers}) : failure(404,"model_not_found");
  return Response.json({ models, next_cursor:rows.length>p.limit ? models.at(-1)!.id : null }, {headers});
}

async function listFiles(db: NodePgDatabase, p: z.output<typeof manifest>) {
  const after = p.cursor ? sql`AND mf.id > ${p.cursor}::uuid` : sql``;
  const {rows} = await db.execute(sql`
    SELECT s.hf_commit_sha, m.hf_repo_id, files.id, files.path, files.size_bytes, files.sha256
    ${current}
    LEFT JOIN LATERAL (
      SELECT mf.id,mf.path,mf.size_bytes::text,coalesce(mf.sha256,c.sha256) AS sha256
      FROM model_files mf LEFT JOIN file_checksums c ON c.file_id=mf.id
      WHERE mf.snapshot_id=s.id ${after} ORDER BY mf.id LIMIT ${p.limit+1}
    ) files ON true WHERE s.id=${p.snapshot_id}::uuid
      AND EXISTS (SELECT FROM model_files f WHERE f.snapshot_id=s.id AND f.size_bytes>0)
      ORDER BY files.id`);
  const first = rows[0];
  if (!first) return failure(404,"snapshot_not_found");
  const files = rows.slice(0,p.limit).filter(r=>r.id!==null).map(r=>({
    file_id:r.id, path:r.path, size_bytes:r.size_bytes, sha256:r.sha256,
  }));
  return Response.json({snapshot_id:p.snapshot_id, hf_repo_id:first.hf_repo_id,
    hf_commit_sha:first.hf_commit_sha, files, next_cursor:rows.length>p.limit ? files.at(-1)!.file_id : null},{headers});
}

async function stats(db: NodePgDatabase) {
  const {rows} = await db.execute(sql`
    SELECT count(*)::int AS models,count(*)::int AS snapshots,coalesce(sum(files),0)::int AS files,
      coalesce(sum(bytes),0)::text AS tracked_bytes,coalesce(sum(bytes*copies),0)::text AS verified_bytes,
      count(*) FILTER (WHERE copies>0)::int AS models_preserved,
      count(*) FILTER (WHERE copies<3)::int AS models_at_risk,
      count(*) FILTER (WHERE copies=0)::int AS snapshots_with_zero_verified_backups,
      coalesce(sum(copies),0)::int AS verified_backups,
      coalesce(sum(active_seeders) FILTER (WHERE allowed AND bt_v2_infohash IS NOT NULL),0)::int AS active_seeders,
      (SELECT count(*)::int FROM nodes WHERE status='active') AS nodes,
      statement_timestamp() AS generated_at
    FROM (${catalog}) catalog`);
  const row = rows[0];
  return Response.json({ ...row, generated_at:timestamp.parse(row?.generated_at) },{headers});
}

export async function catalogRead(db: NodePgDatabase, request: Request, endpoint: Endpoint) {
  const url = new URL(request.url);
  if(endpoint==="model"){
    const id=url.pathname.split("/")[3];
    if(!["GET","HEAD"].includes(request.method)||url.search||url.pathname!=="/api/models/"+id||!z.uuid().safeParse(id).success||!id)return invalid();
    return listModels(db,{limit:1},id);
  }
  if (!["GET","HEAD"].includes(request.method) || url.pathname !== "/api/"+endpoint || url.search.length>512) return invalid();
  const params = Object.fromEntries(url.searchParams);
  if (Object.keys(params).length !== url.searchParams.size) return invalid();
  if (endpoint === "stats") return url.search ? invalid() : stats(db);
  if (endpoint === "manifest") {
    const parsed = manifest.safeParse(params);
    return parsed.success ? listFiles(db,parsed.data) : invalid();
  }
  const parsed = filters.safeParse(params);
  return parsed.success ? listModels(db,parsed.data) : invalid();
}

export async function handleCatalog(request: Request, endpoint: Endpoint) {
  try {
    return await catalogRead(database("catalog"),request,endpoint);
  } catch {
    console.error("Catalog read failed");
    return failure(503,"service_unavailable");
  }
}

// Explicit public fields only. One read snapshot, no holder data or revocable discovery links.
export async function exportCatalog(db:NodePgDatabase) {
  const {rows}=await db.execute(sql`
    SELECT m.hf_repo_id,m.publisher,m.format,m.variant_type,m.vram_gb_estimate,m.downloads,s.hf_commit_sha,s.id AS snapshot_id,
      coalesce(s.license_name,case when not m.redistribution_allowed then m.license_name end) AS license_name,
      v.verified_backup_count::int AS verified_backup_count,
      sum(f.size_bytes)::text AS total_bytes,
      json_agg(json_build_object('path',f.path,'size_bytes',f.size_bytes::text,'sha256',coalesce(f.sha256,h.sha256)) ORDER BY f.path) AS files
    ${current}
    JOIN verified_backup_counts v ON v.snapshot_id=s.id
    JOIN model_files f ON f.snapshot_id=s.id LEFT JOIN file_checksums h ON h.file_id=f.id
    GROUP BY m.id,s.id,v.verified_backup_count HAVING sum(f.size_bytes)>0 ORDER BY m.hf_repo_id`);
  return new Response(rows.map(row=>JSON.stringify(row)+"\n").join(""),{headers:{
    "Content-Type":"application/x-ndjson; charset=utf-8",
    "Cache-Control":"public, max-age=60, s-maxage=600, stale-while-revalidate=60",
    "X-Content-Type-Options":"nosniff"
  }});
}
export async function handleExport(){
  try{return await exportCatalog(database("catalog"));}
  catch{return failure(503,"service_unavailable");}
}
