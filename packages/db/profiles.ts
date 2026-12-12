import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { database, failure, signedJson } from "./api";

const update = z.strictObject({ revision:z.uuidv4(), visible:z.boolean() });
const reply = z.union([
  z.strictObject({revision:z.uuidv4(),profile_id:z.uuidv4().nullable()}),
  z.strictObject({error:z.enum(["unauthenticated","profile_changed"])}),
]);
const events = z.array(z.strictObject({
  profile_id:z.uuidv4(), hf_repo_id:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/), verified_day:z.iso.date(),
})).max(20);

export async function profileWrite(db:NodePgDatabase,origin:string,request:Request) {
  const signed = await signedJson(db,origin,request,"/api/profile");
  if (signed instanceof Response) return signed;
  const stateOnly = /^\s*\{\s*\}\s*$/.test(signed.text);
  const change = update.safeParse(signed.data);
  // Exactly two keys. Neither a UUID nor a boolean can contain a colon.
  if (!stateOnly && (!change.success || signed.text.includes("\\") || signed.text.split(":").length!==3))
    return failure(400,"invalid_profile");
  const { rows } = await db.execute(sql`SELECT public.profile_setting(
    ${signed.key},${change.data?.revision ?? null}::uuid,${change.data?.visible ?? null}::boolean) AS result`);
  const result = reply.parse(rows[0]?.result);
  if ("error" in result) return failure(result.error==="profile_changed"?409:401,result.error);
  return Response.json(result,{headers:{"Cache-Control":"private, no-store"}});
}

export async function activityRead(db:NodePgDatabase,request:Request) {
  const url = new URL(request.url);
  const target = url.searchParams.get("profile_id");
  if (!["GET","HEAD"].includes(request.method) || url.pathname!=="/api/activity" ||
      (url.search && (url.searchParams.size!==1 || !z.uuidv4().safeParse(target).success || url.search.length>64)))
    return failure(400,"invalid_query");
  const {rows} = await db.execute(sql`SELECT profile_id,hf_repo_id,verified_day
    FROM public.recent_activity(${target}::uuid)`);
  // Hidden, unknown and empty profiles have identical responses.
  return Response.json({events:events.parse(rows)},{headers:{"Cache-Control":"no-store"}});
}

export async function handleProfile(request:Request) {
  try {
    const origin = process.env.REGISTRY_ORIGIN;
    if (origin) return await profileWrite(database(),origin,request);
  } catch { console.error("Profile setting failed"); }
  return failure(503,"service_unavailable");
}

export async function handleActivity(request:Request) {
  try { return await activityRead(database("activity"),request); }
  catch {
    console.error("Activity read failed");
    return failure(503,"service_unavailable");
  }
}
