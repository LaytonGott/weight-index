import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { database, failure } from "./api";

const row = z.object({ hash:z.string().regex(/^[0-9a-f]{40}$/), trackers:z.array(z.string()) });

// The only hosts this server may contact for a count. A public-looking name can
// point at a private address, so a published tracker is not enough on its own.
const COUNTED = new Set(["tracker.pirateface.co:6969"]);
export function canCount(tracker: string) {
  const url = URL.parse(tracker);
  return !!url && /^https?:$/.test(url.protocol) && url.pathname === "/announce" && !url.username && !url.password &&
    !url.search && !url.hash && COUNTED.has(url.host);
}

/** The tracker's own totals page. Asking for it does not join the swarm. */
export function countUrl(tracker: string, hash: string) {
  return tracker.replace(/announce$/,"scrape") + "?info_hash=" + hash.replace(/../g,"%$&");
}

/** Full copies the tracker can see right now. The reply holds totals only, never addresses. */
export function readCount(reply: Uint8Array, hash: string) {
  const text = Buffer.from(reply).toString("latin1");
  const start = text.indexOf("20:" + Buffer.from(hash,"hex").toString("latin1") + "d");
  const match = start < 0 ? null : /^d(?:[0-9]+:[a-z_]+i[0-9]+e)*?8:completei([0-9]{1,7})e/.exec(text.slice(start+23));
  return match ? Number(match[1]) : null;
}

export async function count(tracker: string, hash: string) {
  if (!canCount(tracker)) return null;
  try {
    const reply = await fetch(countUrl(tracker,hash), { redirect:"error", cache:"no-store", signal:AbortSignal.timeout(4000) });
    if (!reply.ok || !reply.body) return null;
    const reader = reply.body.getReader();
    const { value } = await reader.read();
    await reader.cancel();
    return value && value.length <= 4096 ? readCount(value,hash) : null;
  } catch { return null; }
}

export async function sharingRead(db: NodePgDatabase, request: Request, ask = count) {
  const url = new URL(request.url), id = url.searchParams.get("snapshot_id");
  if (!["GET","HEAD"].includes(request.method) || url.searchParams.size !== 1 || !z.uuid().safeParse(id).success)
    return failure(400,"invalid_query");
  const { rows } = await db.execute(sql`
    SELECT m.bt_v1_infohash AS hash,m.bt_trackers AS trackers
    FROM models m JOIN model_snapshots s ON s.model_id=m.id AND s.hf_commit_sha=m.current_hf_commit_sha
    WHERE s.id=${id}::uuid AND s.sealed_at IS NOT NULL AND m.redistribution_allowed AND m.bt_v1_infohash IS NOT NULL
      AND s.license_type=m.license_type AND s.license_name IS NOT DISTINCT FROM m.license_name`);
  if (!rows[0]) return failure(404,"not_shared");
  const { hash, trackers } = row.parse(rows[0]);
  const counts = await Promise.all(trackers.filter(t => t.startsWith("http")).map(t => ask(t,hash)));
  const known = counts.filter(n => n !== null);
  const sharing = known.length ? Math.max(...known) : null;
  return Response.json({ snapshot_id:id, sharing, checked_at:new Date().toISOString() }, { headers:{
    "Cache-Control":"public, max-age=60, s-maxage=" + (sharing === null ? 60 : 300),
  }});
}

export async function handleSharing(request: Request) {
  try {
    return await sharingRead(database("catalog"),request);
  } catch {
    console.error("Sharing count failed");
    return failure(503,"service_unavailable");
  }
}
