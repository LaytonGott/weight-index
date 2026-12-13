import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { nodes, writeReceipts } from "./schema";
import { checkSignature, type SignedWrite } from "./signature";

export const publicNodeFields = { node_id: nodes.id, auth_method: nodes.authMethod,
  capacity_bytes: nodes.capacityBytes, created_at: nodes.createdAt };
type Created = { node_id: string; auth_method: string; capacity_bytes: number; created_at: Date };
type Admission =
  | { ok: true; publicKey: string; body: Buffer; created?: Created }
  | { ok: false; error: "unauthenticated" | "replayed" | "rate_limited" |
      "invalid_json" | "invalid_capacity" | "already_registered" };

const denied = { ok: false, error: "unauthenticated" } as const;

// Require a single decimal integer, including on runtimes that round JSON numbers.
export function capacityFrom(text: string) {
  const match = /^\s*\{\s*"capacity_bytes"\s*:\s*(0|[1-9]\d*)\s*\}\s*$/.exec(text);
  const value = Number(match?.[1]);
  return Number.isSafeInteger(value) ? value : null;
}

/** Registration commits the node and its receipt together. */
export async function admitWrite(db: NodePgDatabase, audience: string, request: SignedWrite): Promise<Admission> {
  if (request.body.byteLength > 16384) return denied;
  const body = Buffer.from(request.body);
  const identity = checkSignature(audience, { ...request, body });
  if (!identity) return denied;
  const { key, timestamp, nonce } = identity;
  const submission=request.path==="/api/submit";
  const registration = request.path === "/api/nodes/register";
  let capacityBytes = 0;
  if (registration) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
      JSON.parse(text);
      capacityBytes = capacityFrom(text) ?? 0;
    } catch {
      return { ok: false, error: "invalid_json" };
    }
    if (!capacityBytes) return { ok: false, error: "invalid_capacity" };
  } else if(!submission) {
    const active = await db.execute(sql`SELECT 1 FROM nodes WHERE ed25519_public_key = ${key}
      AND status = 'active'`);
    if (!active.rows.length) return denied;
  }

  // Serialize admission by identity. In READ COMMITTED the next statement sees
  // the previous holder's committed receipt, even when the lock had to wait.
  return db.transaction<Admission>(async tx => {
    await tx.execute(sql`SET LOCAL lock_timeout = '300ms'`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const { rows: [state] } = await tx.execute<{ fresh: boolean; limited: boolean }>(sql`
      SELECT abs(extract(epoch FROM clock_timestamp()) - ${timestamp}::bigint) <= 300 AS fresh,
        (SELECT count(*) FROM write_receipts WHERE public_key = ${key}
          AND accepted_at > statement_timestamp() - interval '1 minute') >= ${submission ? 2 : 120} AS limited
    `);
    if (!state?.fresh) return denied;
    if (state.limited) return { ok: false, error: "rate_limited" };
    if(submission){
      await tx.execute(sql`SELECT pg_advisory_xact_lock(9201,6)`);
      const recent=await tx.execute(sql`SELECT 1 FROM write_receipts WHERE accepted_at>now()-interval '1 minute' LIMIT 1 OFFSET 299`);
      if(recent.rows.length)return {ok:false,error:"rate_limited"};
    }
    if (registration) {
      const existing = await tx.execute(sql`SELECT EXISTS (
        SELECT 1 FROM write_receipts WHERE public_key = ${key} AND nonce = ${nonce}
      ) AS replay FROM nodes WHERE ed25519_public_key = ${key}`);
      if (existing.rows.length) {
        return { ok: false, error: existing.rows[0]?.replay ? "replayed" : "already_registered" };
      }
      // A fresh key cannot bypass the registry-wide registration budget.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(9201, 1)`);
      const budget = await tx.execute(sql`SELECT 1 FROM write_receipts
        WHERE registration AND accepted_at > statement_timestamp() - interval '1 minute'
        LIMIT 1 OFFSET 299`);
      if (budget.rows.length) return { ok: false, error: "rate_limited" };
    }
    const inserted = await tx.insert(writeReceipts).values({ publicKey: key, nonce, registration })
      .onConflictDoNothing().returning({ nonce: writeReceipts.nonce });
    if (!inserted.length) return { ok: false, error: "replayed" };
    // The longest remaining validity of a future-dated request is ten minutes.
    await tx.execute(sql`DELETE FROM write_receipts WHERE ctid IN (
      SELECT ctid FROM write_receipts WHERE accepted_at < statement_timestamp() - interval '11 minutes'
      ORDER BY accepted_at LIMIT 32 FOR UPDATE SKIP LOCKED
    )`);
    if (registration) {
      const [created] = await tx.insert(nodes).values({
        ed25519PublicKey: key, authMethod: "ed25519", capacityBytes,
      }).returning(publicNodeFields);
      if (!created) throw new Error("Registration failed");
      return { ok: true, publicKey: key, body, created };
    }
    return { ok: true, publicKey: key, body };
  }, { isolationLevel: "read committed" }).catch((error: unknown): Admission => {
    const cause = error instanceof Error ? error.cause : undefined;
    if (cause instanceof Error && "code" in cause && cause.code === "55P03") {
      return { ok: false, error: "rate_limited" };
    }
    throw error;
  });
}
