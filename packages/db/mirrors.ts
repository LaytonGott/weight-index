import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { database, failure, signedJson } from "./api";

export function mirrorBase(raw:string) {
  if(raw.length>512 || !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:\/[A-Za-z0-9_-][A-Za-z0-9._~-]*)*\/?$/.test(raw)) return;
  const url=URL.parse(raw);
  if(!url || url.hostname.length>253 || /\.(?:internal|localhost|local|lan|home|onion|arpa|invalid|test)$/.test(url.hostname))return;
  const base=url.href.endsWith("/")?url.href:url.href+"/";
  return base.length<=512?base:undefined;
}
const body=z.strictObject({snapshot_id:z.uuid(),mirror_url:z.string(),provider_label:z.string().regex(/^[A-Za-z0-9 _.-]{1,48}$/).optional()});
export async function advertise(db:NodePgDatabase,origin:string,request:Request) {
  const signed=await signedJson(db,origin,request,"/api/mirrors");
  if(signed instanceof Response)return signed;
  const input=body.safeParse(signed.data);
  if(!input.success || signed.text.includes("\\") || signed.text.split(":").length!==Object.keys(input.data).length+2)
    return failure(400,"invalid_mirror");
  const base=mirrorBase(input.data.mirror_url);
  if(!base || /[0-9]+(?:[.][0-9]+){3}/.test(input.data.provider_label??""))return failure(400,"invalid_mirror");
  const {rows}=await db.execute(sql`SELECT advertise_mirror(${signed.key},${input.data.snapshot_id}::uuid,${base},${input.data.provider_label??null}) AS ok`);
  return rows[0]?.ok===true ? Response.json({status:"pending"},{status:202,headers:{"Cache-Control":"no-store"}}) : failure(409,"mirror_unavailable");
}
export async function handleMirror(request:Request) {
  try {
    if(process.env.REGISTRY_ORIGIN)return await advertise(database(),process.env.REGISTRY_ORIGIN,request);
  } catch { console.error("Mirror submission failed"); }
  return failure(503,"service_unavailable");
}
