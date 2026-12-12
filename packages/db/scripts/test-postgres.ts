import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, mkdtempDisposable, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import EmbeddedPostgres from "embedded-postgres";
import { Pool, type PoolConfig } from "pg";
import journal from "../migrations/meta/_journal.json";

export async function freePort() {
  const server = createServer();
  return new Promise<number>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (!address || typeof address === "string") reject(new Error("No test port"));
        else resolve(address.port);
      });
    });
  });
}

// pg-pool can resolve end() while idle sockets are still closing. Wait for
// the clients' end events before sending SIGINT to the temporary server.
export function testPool(config: PoolConfig) {
  const pool = new Pool(config);
  const closing = new Set<Promise<void>>();
  pool.on("connect", client => {
    const ended = new Promise<void>(resolve => client.once("end", resolve));
    closing.add(ended);
    void ended.then(() => closing.delete(ended));
  });
  return Object.assign(pool, {
    async shutdown() {
      await pool.end();
      await Promise.all(closing);
    },
  });
}

// Each test owns its private cluster. Never read DATABASE_URL or use a shared DB.
export async function testPostgres(t: TestContext, seedBeforeClockMigration?: (pool: Pool) => Promise<void>) {
  const databaseDir = await mkdtemp(join(tmpdir(), "weight-index-test-"));
  const password = randomBytes(32).toString("hex");
  const clusterOptions = {
    password, user: "postgres", authMethod: "scram-sha-256" as const,
    databaseDir,
    persistent: true, autoRehydrateSymlinks: true,
    postgresFlags: ["-h", "127.0.0.1", "-c", "log_statement=none"],
    initdbFlags: ["--encoding=UTF8", "--no-sync"],
    onLog: () => {},
  };
  await new EmbeddedPostgres(clusterOptions).initialise();
  const port = await freePort();
  const cluster = new EmbeddedPostgres({ ...clusterOptions, port });
  await cluster.start();
  const pool = testPool({ host: "127.0.0.1", port, user: "postgres", password,
    database: "postgres", max: 8, connectionTimeoutMillis: 5000 });
  const login = randomBytes(32).toString("hex");
  const appPool = testPool({ host: "127.0.0.1", port, user: "test_web", password: login,
    database: "postgres", max: 8, connectionTimeoutMillis: 5000, options: "-c role=weight_index_app" });
  t.after(async () => {
    await appPool.shutdown();
    await pool.shutdown();
    await cluster.stop();
    // Windows can briefly retain a directory handle after the server exits.
    // Only remove this test's fresh mkdtemp directory. Propagate final errors.
    await rm(databaseDir, { recursive: true, maxRetries: 12, retryDelay: 150 });
  });
  const db = drizzle(pool);
  if (seedBeforeClockMigration) {
    // Upgrade an actual historical database. Never disable a trigger or override the clock.
    const prefix = await mkdtempDisposable(join(tmpdir(), "weight-migrations-"));
    try {
      const entries = journal.entries.filter(entry => entry.idx < 3);
      await mkdir(join(prefix.path, "meta"));
      await writeFile(join(prefix.path, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
      for (const { tag } of entries) await copyFile(`migrations/${tag}.sql`, join(prefix.path, tag + ".sql"));
      await migrate(db, { migrationsFolder: prefix.path });
      await seedBeforeClockMigration(pool);
    } finally {
      await prefix.remove();
    }
  }
  await migrate(db, { migrationsFolder: "./migrations" });
  await pool.query(`CREATE ROLE test_web LOGIN NOSUPERUSER NOINHERIT PASSWORD '${login}' IN ROLE weight_index_app`);
  const appUrl = `postgres://test_web:${login}@127.0.0.1:${port}/postgres?options=-c%20role%3Dweight_index_app`;
  return { db, pool, app: drizzle(appPool), appUrl, databaseDir };
}
