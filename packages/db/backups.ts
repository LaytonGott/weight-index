import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { database, failure, signedJson } from "./api";

type Action = "list" | "withdraw";
const bytes = z.string().regex(/^[0-9]+$/);
const results = {
  list: z.strictObject({
    capacity_bytes: bytes, committed_bytes: bytes, total_holdings: z.int().nonnegative(),
    holdings: z.array(z.strictObject({
      snapshot_id: z.uuid(), hf_repo_id: z.string(), committed_bytes: bytes, total_bytes: bytes,
      verified_copies: z.int().nonnegative(), complete: z.boolean(), current: z.boolean(), planned: z.boolean(),
    })).max(201),
  }),
  withdraw: z.strictObject({ withdrawn: z.uuid() }),
};
const errors = { unauthenticated: 401, backup_not_found: 404, challenge_open: 409 };
const problem = z.strictObject({ error: z.enum(Object.keys(errors) as (keyof typeof errors)[]) });

export async function backupWrite(db: NodePgDatabase, origin: string, request: Request, action: Action) {
  const signed = await signedJson(db, origin, request, "/api/backups/" + action);
  if (signed instanceof Response) return signed;
  // list may name one snapshot to always include. withdraw must name one.
  const input = (action === "list" ? z.strictObject({ snapshot_id: z.uuid().optional() })
    : z.strictObject({ snapshot_id: z.uuid() })).safeParse(signed.data);
  if (!input.success || signed.text.includes("\\") ||
      signed.text.split(":").length !== ("snapshot_id" in input.data ? 2 : 1))
    return failure(400, "invalid_backup");
  const id = input.data.snapshot_id ?? null;
  const { rows } = await db.execute(sql`SELECT public.backup_action(${signed.key},${action},${id}::uuid) AS result`);
  const result = rows[0]?.result;
  const rejected = problem.safeParse(result);
  if (rejected.success) return failure(errors[rejected.data.error], rejected.data.error);
  return Response.json(results[action].parse(result), { headers: { "Cache-Control": "private, no-store" } });
}

export async function handleBackup(request: Request, action: Action) {
  try {
    const origin = process.env.REGISTRY_ORIGIN;
    if (!origin) return failure(503, "service_unavailable");
    return await backupWrite(database(), origin, request, action);
  } catch {
    console.error("Backup operation failed");
    return failure(503, "service_unavailable");
  }
}
