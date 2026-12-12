import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { database, failure, signedJson } from "./api";

type Action = "recommend" | "reserve" | "release";
const reservation = z.strictObject({
  reservation_id: z.uuid(), snapshot_id: z.uuid(), expires_at: z.iso.datetime({ offset: true }),
});
const bytes = z.string().regex(/^[0-9]+$/);
const results = {
  recommend: z.strictObject({
    recommendations: z.array(z.strictObject({
      snapshot_id: z.uuid(), hf_repo_id: z.string(), total_bytes: bytes, additional_bytes: bytes,
      verified_copies: z.int().nonnegative(), pending: z.int().nonnegative(),
    })).max(10),
    reservations: z.array(reservation).max(10),
  }),
  reserve: reservation,
  release: z.strictObject({ released: z.uuid() }),
};
const errors = {
  unauthenticated: 401, snapshot_not_found: 404, reservation_not_found: 404,
  already_reserved: 409, unavailable: 409,
};
const problem = z.strictObject({ error: z.enum(Object.keys(errors) as (keyof typeof errors)[]) });

export async function assignmentWrite(db: NodePgDatabase, origin: string, request: Request, action: Action) {
  const signed = await signedJson(db, origin, request, "/api/assignments/" + action);
  if (signed instanceof Response) return signed;
  const field = action === "release" ? "reservation_id" : "snapshot_id";
  const input = (action === "recommend" ? z.strictObject({}) : z.strictObject({ [field]: z.uuid() }))
    .safeParse(signed.data);
  if (!input.success || signed.text.includes("\\") ||
      signed.text.split(":").length !== (action === "recommend" ? 1 : 2))
    return failure(400, "invalid_assignment");
  const id = action === "recommend" ? null : z.record(z.string(), z.uuid()).parse(input.data)[field];
  const { rows } = await db.execute(sql`SELECT public.assignment(${signed.key},${action},${id}::uuid) AS result`);
  const result = rows[0]?.result;
  const rejected = problem.safeParse(result);
  if (rejected.success) return failure(errors[rejected.data.error], rejected.data.error);
  return Response.json(results[action].parse(result), {
    status: action === "reserve" ? 201 : 200, headers: { "Cache-Control": "private, no-store" },
  });
}

export async function handleAssignment(request: Request, action: Action) {
  try {
    const origin = process.env.REGISTRY_ORIGIN;
    if (!origin) return failure(503, "service_unavailable");
    return await assignmentWrite(database(), origin, request, action);
  } catch {
    console.error("Assignment operation failed");
    return failure(503, "service_unavailable");
  }
}
