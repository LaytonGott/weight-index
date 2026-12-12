// Optional smoke test against public metadata. No configured database is used.
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { fetchRevision, saveRevision, seeds } from "./huggingface";

const client = new PGlite();
try {
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: "./migrations" });
  for (const entry of seeds) {
    const data = await fetchRevision(entry);
    assert.equal(await saveRevision(db, data), "sealed");
    assert.equal(await saveRevision(db, data), "unchanged");
    console.log(entry.repo, data.model.licenseType, data.files.length, data.model.redistributionAllowed);
  }
  console.log((await client.query("SELECT count(*) AS files, count(sha256) AS checksums FROM model_files")).rows);
} finally {
  await client.close();
}
