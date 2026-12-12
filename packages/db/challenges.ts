import { createHash, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { database, failure, signedJson } from "./api";

const requestPath = "/api/challenges/request";
type Target = typeof requestPath | "/api/challenges/verify";
const headers = { "Cache-Control": "private, no-store" };
const hex = z.string().regex(/^[0-9a-f]{64}$/);
const ask = z.strictObject({ file_id: z.uuid() });
const submit = z.strictObject({ challenge_id: z.uuid(), digest: hex });
const issued = z.strictObject({
  challenge_id: z.uuid(), file_id: z.uuid(), offset: z.int().nonnegative(),
  length: z.int().min(1).max(1048576), nonce: hex, expires_at: z.iso.datetime({ offset: true }),
});
const codes = {
  unauthenticated: 401, file_not_found: 404, challenge_not_found: 404, wrong_node: 403,
  no_trusted_reference: 409, insufficient_capacity: 409, challenge_open: 409, already_answered: 409, rate_limited: 429, recent_pass: 429,
};
const problem = z.strictObject({ error: z.enum(Object.keys(codes) as (keyof typeof codes)[]) });

export async function challengeWrite(db: NodePgDatabase, audience: string, request: Request, target: Target) {
  const signed = await signedJson(db, audience, request, target);
  if (signed instanceof Response) return signed;
  // All supported values are UUIDs or hex strings. Reject duplicate or escaped keys.
  if (signed.text.includes("\\") || signed.text.split(":").length !== (target === requestPath ? 2 : 3))
    return failure(400, "invalid_challenge");
  if (target === requestPath) {
    const input = ask.safeParse(signed.data);
    if (!input.success) return failure(400, "invalid_challenge");
    const query = await db.execute(sql`SELECT public.issue_challenge(
      ${signed.key}, ${input.data.file_id}::uuid) AS result`);
    const result = z.union([problem, issued]).parse(query.rows[0]?.result);
    if ("error" in result) return failure(codes[result.error], result.error);
    return Response.json(result, { headers });
  }
  const input = submit.safeParse(signed.data);
  if (!input.success) return failure(400, "invalid_challenge");
  const { challenge_id: id, digest } = input.data;
  return db.transaction(async tx => {
    const query = await tx.execute(sql`SELECT public.lock_challenge(${signed.key}, ${id}::uuid) AS result`);
    const proof = z.union([problem, z.strictObject({ commitment: hex })]).parse(query.rows[0]?.result);
    if ("error" in proof) return failure(codes[proof.error], proof.error);
    const commitment = createHash("sha256").update(Buffer.from(digest, "hex")).digest();
    const matched = timingSafeEqual(commitment, Buffer.from(proof.commitment, "hex"));
    const outcome = await tx.execute(sql`SELECT public.finish_challenge(
      ${signed.key}, ${id}::uuid, ${digest}, ${matched}) AS result`);
    const result = z.enum(["passed", "failed", "expired"]).parse(outcome.rows[0]?.result);
    return Response.json({
      challenge_id: id, result: result === "expired" ? "failed" : result,
      backup_verified: result === "passed", ...(result === "expired" ? { reason: "expired" } : {}),
    }, { headers });
  });
}

export async function handleChallenge(request: Request, target: Target) {
  try {
    const origin = process.env.REGISTRY_ORIGIN;
    if (!origin) return failure(503, "service_unavailable");
    return await challengeWrite(database(), origin, request, target);
  } catch {
    console.error("Challenge operation failed");
    return failure(503, "service_unavailable");
  }
}
