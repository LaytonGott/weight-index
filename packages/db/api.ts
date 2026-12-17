import { fetchRevision } from "./scripts/huggingface";
import { and, eq, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type ClientBase } from "pg";
import { admitWrite, capacityFrom, publicNodeFields } from "./auth";
import { nodes } from "./schema";

const headers = { "Cache-Control": "private, no-store" };
export function failure(status: number, error: string) {
  return Response.json({ error, message: error.replaceAll("_", " ") }, { status, headers });
}

// Keep this set in sync with migrations. Only the app group gets object
// grants. A login can RESET ROLE, so inspect the login and group together.
const webGrants = [
  "SELECT model_snapshots", "SELECT model_files", "SELECT file_checksums",
  "SELECT models", "SELECT verified_backup_counts", "SELECT live_seeders",
  "SELECT nodes", "INSERT nodes", "UPDATE nodes.capacity_bytes",
  "SELECT write_receipts", "INSERT write_receipts", "DELETE write_receipts",
  "UPDATE write_receipts.registration",
  "EXECUTE issue_challenge(text,uuid)", "EXECUTE lock_challenge(text,uuid)",
  "EXECUTE finish_challenge(text,uuid,text,boolean)", "EXECUTE assignment(text,text,uuid)",
  "EXECUTE seeding_report(text,uuid,text)", "EXECUTE backup_action(text,text,uuid,integer)", "EXECUTE profile_setting(text,uuid,boolean)",
  "EXECUTE recent_activity(uuid)", "SELECT active_mirrors", "EXECUTE advertise_mirror(text,uuid,text,text)",
];

export async function checkWebRole(client:ClientBase) {
  await client.query("SET search_path TO pg_catalog, public, pg_temp");
  // During a rolling upgrade the index procedure may not yet be installed.
  const grant="EXECUTE submit_repository(text,uuid,jsonb)";
  const installed=await client.query("SELECT to_regprocedure('public.submit_repository(text,uuid,jsonb)') IS NOT NULL AS ready");
  const {rows}=await client.query(`
    WITH principals AS (
      SELECT * FROM pg_roles WHERE rolname IN (session_user,current_user,'weight_index_app')
    ), relations AS (
      SELECT * FROM pg_class WHERE relnamespace='public'::regnamespace
    ), routines AS (
      SELECT * FROM pg_proc WHERE pronamespace='public'::regnamespace
    ), objects AS (
      SELECT quote_ident(relname) AS object, relacl AS acl FROM relations
      UNION ALL
      SELECT quote_ident(c.relname)||'.'||quote_ident(a.attname), a.attacl
        FROM relations c JOIN pg_attribute a ON a.attrelid=c.oid WHERE a.attacl IS NOT NULL
      UNION ALL
      SELECT oid::regprocedure::text, coalesce(proacl,acldefault('f',proowner))
        FROM routines WHERE prorettype<>'trigger'::regtype OR prosecdef OR proacl IS NOT NULL
    ), rights AS (
      SELECT a.grantee,a.is_grantable,a.privilege_type||' '||o.object AS permission
        FROM objects o CROSS JOIN LATERAL aclexplode(o.acl) a
        WHERE a.grantee=0 OR a.grantee IN (SELECT oid FROM principals)
    )
    SELECT current_user IN (session_user,'weight_index_app') AND
      pg_has_role(session_user,'weight_index_app','MEMBER') AND
      pg_has_role(current_user,'weight_index_app','USAGE') AND
      has_schema_privilege('public','USAGE') AND
      NOT EXISTS (SELECT FROM pg_auth_members m JOIN principals r ON r.oid=m.member
        WHERE m.admin_option OR m.roleid<>'weight_index_app'::regrole) AND
      NOT EXISTS (SELECT FROM principals r WHERE r.rolsuper OR r.rolcreaterole OR r.rolcreatedb
        OR r.rolreplication OR r.rolbypassrls OR (r.rolname='weight_index_app' AND r.rolcanlogin)
        OR has_schema_privilege(r.oid,'public','CREATE,USAGE WITH GRANT OPTION')
        OR has_database_privilege(r.oid,current_database(),'CREATE,CONNECT WITH GRANT OPTION,TEMP WITH GRANT OPTION')
        OR EXISTS (SELECT FROM pg_database WHERE datname=current_database() AND datdba=r.oid)
        OR EXISTS (SELECT FROM pg_namespace WHERE nspname='public' AND nspowner=r.oid)
        OR EXISTS (SELECT FROM relations WHERE relowner=r.oid)
        OR EXISTS (SELECT FROM routines WHERE proowner=r.oid)
        OR EXISTS (SELECT FROM pg_type WHERE typnamespace='public'::regnamespace AND typowner=r.oid)) AND
      NOT EXISTS (SELECT FROM rights WHERE grantee<>'weight_index_app'::regrole
        OR is_grantable OR permission<>ALL($1::text[])) AND
      NOT EXISTS (SELECT unnest($1::text[]) EXCEPT SELECT permission FROM rights) AS safe`,[installed.rows[0]?.ready?[...webGrants,grant]:webGrants]);
  if(rows[0]?.safe!==true) {
    console.error("Unsafe web database role");
    throw new Error("Unsafe web database role");
  }
}

const connections: Partial<Record<"writes" | "catalog" | "activity", NodePgDatabase>> = {};
export function database(scope: "writes" | "catalog" | "activity" = "writes") {
  const existing = connections[scope];
  if (existing) return existing;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("Database unavailable");
  const pool = new Pool({
    onConnect:checkWebRole,
    connectionString, max: scope === "activity" ? 1 : scope === "catalog" ? 2 : 8,
    // A sleeping database can take a few seconds to accept a new connection.
    // One second turned those wakeups into 503s on public reads.
    connectionTimeoutMillis: scope === "writes" ? 3000 : 4000, statement_timeout: 5000,
  });
  pool.on("error", () => console.error("Database connection lost"));
  return connections[scope] = drizzle(pool);
}

async function readBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > 16384) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function signedJson(db: NodePgDatabase, audience: string, request: Request, target: string) {
  const url = new URL(request.url);
  if (url.pathname !== target || url.search || url.hash || request.method !== "POST")
    return failure(400, "invalid_target");
  if (request.headers.has("content-encoding") ||
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? ""))
    return failure(415, "expected_json");
  const body = await readBody(request);
  if (!body) return failure(413, "payload_too_large");
  const admission = await admitWrite(db, audience, {
    path: target, method: request.method, body, authorization: request.headers.get("authorization") ?? "",
  });
  if (!admission.ok) {
    const code = { unauthenticated: 401, replayed: 409, rate_limited: 429,
      invalid_json: 400, invalid_capacity: 400, already_registered: 409 }[admission.error];
    return failure(code, admission.error);
  }
  if (admission.created) return Response.json(admission.created, { status: 201, headers });
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(admission.body);
    return { key: admission.publicKey, text, data: JSON.parse(text) as unknown };
  } catch {
    return failure(400, "invalid_json");
  }
}

type NodeTarget = "/api/nodes/register" | "/api/nodes/capacity";
export async function nodeWrite(db: NodePgDatabase, audience: string, request: Request, target: NodeTarget) {
  const signed = await signedJson(db, audience, request, target);
  if (signed instanceof Response) return signed;
  if (target !== "/api/nodes/capacity") return failure(503, "service_unavailable");
  const capacityBytes = capacityFrom(signed.text);
  if (capacityBytes === null) return failure(400, "invalid_capacity");
  const [changed] = await db.update(nodes).set({ capacityBytes })
    .where(and(eq(nodes.ed25519PublicKey, signed.key), eq(nodes.status, "active")))
    .returning(publicNodeFields);
  return changed ? Response.json(changed, { headers }) : failure(401, "unauthenticated");
}

export async function handleNodeWrite(request: Request, target: NodeTarget) {
  try {
    const origin = process.env.REGISTRY_ORIGIN;
    if (!origin || !process.env.DATABASE_URL) {
      console.error("Node API configuration missing");
      return failure(503, "service_unavailable");
    }
    return await nodeWrite(database(), origin, request, target);
  } catch {
    console.error("Node API write failed");
    return failure(503, "service_unavailable");
  }
}

export async function submit(db:NodePgDatabase,origin:string,request:Request){
  const signed=await signedJson(db,origin,request,"/api/submit");
  if(signed instanceof Response)return signed;
  const repo=typeof signed.data==="string"?signed.data:"";
  if(repo.length>96 || !/^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*$/.test(repo))return failure(400,"invalid_repository");
  const queue=async(token:string|null,record:unknown=null)=>{
    const {rows}=await db.execute<{state:string}>(sql`SELECT submit_repository(${repo},${token}::uuid,${record?JSON.stringify(record):null}::jsonb) state`);
    return rows[0]!.state;
  };
  const ticket=await queue(null);
  if(ticket==="limited")return failure(429,"rate_limited");
  if(ticket==="pending")return failure(409,"already_requested");
  if(ticket!=="existing"){
    let rev;
    try{rev=await fetchRevision({repo,originCountry:""},undefined,true);}
    catch{await queue(ticket);return failure(422,"public_model_unavailable");}
    const result=await queue(ticket,rev);
    if(result!=="indexed"&&result!=="existing")return failure(422,"unsupported_manifest");
  }
  return Response.json({repo,status:ticket==="existing"?"existing":"indexed"},{headers});
}
export async function handleSubmit(request:Request){
  try{
    if(process.env.REGISTRY_ORIGIN)return await submit(database(),process.env.REGISTRY_ORIGIN,request);
  }catch{console.error("Submission failed");}
  return failure(503,"service_unavailable");
}
