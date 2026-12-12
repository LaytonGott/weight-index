import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { database, failure, signedJson } from "./api";

type Action = "report" | "stop";
const stop=z.strictObject({snapshot_id:z.uuid()});
const report=stop.extend({bt_v2_infohash:z.string().regex(/^[a-f0-9]{64}$/)});
const result=z.union([
  z.strictObject({snapshot_id:z.uuid(),reporting:z.literal(false)}),
  z.strictObject({snapshot_id:z.uuid(),reporting:z.literal(true),expires_at:z.iso.datetime({offset:true})}),
  z.strictObject({error:z.enum(["unauthenticated","verification_required","seeding_unavailable"])}),
]);

export async function seedingWrite(db:NodePgDatabase,origin:string,request:Request,action:Action) {
  const signed=await signedJson(db,origin,request,"/api/seeding/"+action);
  if (signed instanceof Response) return signed;
  const input=(action==="report"?report:stop).safeParse(signed.data);
  if (!input.success || signed.text.includes("\\") || signed.text.split(":").length!==(action==="report"?3:2))
    return failure(400,"invalid_report");
  const hash="bt_v2_infohash" in input.data ? input.data.bt_v2_infohash : null;
  const {rows}=await db.execute(sql`SELECT public.seeding_report(
    ${signed.key},${input.data.snapshot_id}::uuid,${hash}) AS result`);
  const response=result.parse(rows[0]?.result);
  if ("error" in response) return failure(response.error==="unauthenticated"?401:409,response.error);
  return Response.json(response,{headers:{"Cache-Control":"private, no-store"}});
}

export async function handleSeeding(request:Request,action:Action) {
  try {
    const origin=process.env.REGISTRY_ORIGIN;
    if (!origin) return failure(503,"service_unavailable");
    return await seedingWrite(database(),origin,request,action);
  } catch {
    console.error("Seeding report failed");
    return failure(503,"service_unavailable");
  }
}
