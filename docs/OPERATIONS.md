# Operating weight-index

Use the [architecture](ARCHITECTURE.md) for protocol details and the [CLI guide](../README.md) for exact commands. The release check uses synthetic local files and never joins a swarm.

## Before accepting traffic

1. Use a dedicated Postgres 16+ cluster. Take regular physical base backups and continuously archive write-ahead logs (WAL) for point-in-time recovery. Monitor missing segments and archive lag. Keep the entire WAL chain from the oldest retained base backup through the latest acknowledged writes. Isolate registry metadata and the private reference bank from public services. Restrict and encrypt access to backups. Never put model bytes in the database, web filesystem, logs or backups of the registry.
2. Apply `pnpm db:migrate` as the schema owner. Migration 0009 creates two cluster-wide roles and needs CREATEROLE. Inspect each new migration and the effective grants. Keep that login away from application processes.
3. Give one fresh login membership in `weight_index_app` and a different one membership in `weight_index_verifier`. Use inheriting logins or select the corresponding role on connection. Neither login should own objects or have other memberships. Keep schema creation and database administration private. The importer needs its own controlled access to model metadata, manifests and the policy changes made by import triggers.
4. Supply the web login through the web process's `DATABASE_URL` and set `REGISTRY_ORIGIN` to the exact canonical HTTPS origin without a trailing slash. Use loopback HTTP only for isolated development. Do not reuse the web process for ingestion or verification. The private verifier reads an isolated, read-only tree obtained separately with permission.
5. Disable access logs and request capture at every layer, including ingress, tracing, database statements, parameter logging and error reports. Keep only aggregate timings, status counts and fixed failure categories. Never log IPs, headers, submitted values, paths, private proof tuples or connection strings. Disable third-party analytics and telemetry. Enforce TLS, request size limits, timeouts, no framing and no content sniffing at ingress. Preserve API no-store headers and disable caching of registry responses.
6. Check signed registration, current stats, a pinned manifest and a synthetic proof in an isolated environment. Verify that an unapproved model lacks all retrieval fields. Require the [contribution gates](../CONTRIBUTING.md) before accepting outside changes.

The web pool checks each new physical connection. It verifies the app membership of the session and active role, rejects privileged or additional memberships, and compares public relation, column and callable function privileges with the migration allowlist. It checks database and public schema creation rights and ownership, including function ownership. Grant application access to the group only. A fixed unsafe-role alert signals a policy mismatch. Test both allowed and denied queries after grant changes and recycle existing connections. These checks cannot establish that every grant is safe. The application authenticates the key passed to database functions. Compromise of the web role could burn proofs or change consent on another node's behalf. A compromised verifier could publish false references. Treat both as sensitive.

## Routine operation

- Monitor counts of banked challenges per nonempty file privately. Replenish early from trusted pinned originals with `pnpm bank`. A missing checksum or depleted bank can block recommendations or verification. Do not accept contributor-supplied digests or substitute a whole-file hash. Never reset a spent challenge.
- Check the exact commit and terms before each swarm publication. Use the offline command in the README. For a takedown, which owners request through the form linked from `/takedown`, revoke the hash and disable redistribution in the authoritative import policy before importing again. Pause automated imports if they could reinstate permissions. Verify that the API omits the hash, magnet and seeder count and that previous reports no longer count. Revocation cannot recall an already disclosed link.
- Track connection occupancy, transaction timeouts and HTTP 503s separately. Each loaded pool set allows eight write connections, two catalog connections and one activity connection. Budget for multiple processes and independently bundled routes. Web statements have a five-second limit. Activity and catalog acquisition wait up to one second, writes up to three. Bound total concurrency at ingress without collecting network identifiers. Back off on 429 and 503. More keys do not establish independent storage.
- The activity panel polls only when open and visible. Opt-out takes effect on subsequent reads. Previously disclosed information can remain with readers. Recent proofs attest to sampled bytes, and seeding reports are self-reports by verified keys.

## Failure and recovery

- **503 after configuration changes.** Check the configured audience, role memberships, schema version and connection budget privately. Test using the actual login. Never work around a rejection with owner credentials.
- **Invalid or missing reference.** Stop the affected publication. Recheck the offline source and full checksums, then create a fresh bank for the exact revision. Preserve sealed rows. Replace incorrect snapshots through a new upstream commit.
- **Compromised credentials.** Isolate the affected service, revoke its access, rotate compromised credentials and terminate its sessions under the operator's incident procedure. Review changes to references, grants, swarm eligibility and profile consent before restoring access. Follow [private reporting](../SECURITY.md).
- **Lost or compromised contributor key.** Stop the affected client and external seeder. Report suspected compromise privately using the public key only. Never send a private key. A maintainer must verify the incident before suspending a key. A GitHub handle or an unverified report cannot establish control. Under the operator role set the affected node's status to `suspended` by its exact public key and verify one row changed. Check that its counts, reservations, seeding leases and visible profile have disappeared. Retire confirmed compromised keys. Generate a fresh identity on a clean device, register capacity and prove each snapshot again. Never transfer proofs or consent. A lost key cannot be recovered from the registry.
- **Restore.** Keep traffic disabled. Restore an encrypted backup and replay the complete transaction history to a consistent trusted point. Recheck grants and migrations in isolation. Reconcile spent nonces, withdrawn consent, suspended identities, expired leases and revoked discovery before reopening. A stale backup can resurrect used challenges or permissions. If history is incomplete, quarantine the restored database and rebuild from trusted metadata and fresh references with discovery and profiles disabled. Require new registration and proofs on a fresh registry. Never present uncertain counts.
- **Regression.** Stop writes first. Use a compatible prior application build only if its consent, retrieval and challenge rules remain valid against the new schema. Otherwise fix forward with an additive migration. Never edit a shipped migration.

### Restore drill

Before launch, after backup configuration changes and at least quarterly, restore an encrypted base backup into a private, disconnected cluster. Record a known recovery target after test revocations and before a separate test write in a staging environment. Supply the complete archived WAL chain, stop at the target and check the recovered timeline and replay position. Verify both revocations survived, the later change is absent and the web login passes its permission check. Confirm spent challenges cannot be reused and counts match the target. Record elapsed time and recovery lag without identifiers. Treat a missing segment, uncertain consent or unexpected count as a failed drill. Never point live traffic at a drill.

## Repeat the release check

In a fresh local checkout follow [the install and check sequence](../CONTRIBUTING.md), then run `pnpm rehearse`. The command rebuilds Next.js and runs the release test. CI reuses the bundle it just built for browser checks. Run without live credentials as a non-root user with loopback and temporary disk space available. No hosted account is required.

The fixture upgrades an earlier schema with 1,100 generated Ed25519 identities, ten distinct one-byte files and ten rounds of SHA-256 challenges spaced eight days apart. Of 900 full claims, 50 have failed answers and 50 have expirations. Another 200 keys hold half the files. The 100,000 outcomes include 99,000 passes, 500 failures and 500 expirations. All triggers remain enabled. Historical rows exercise query planning. A separate five-file revision exercises the signed compiled CLI against the built HTTP handlers. The test uses a restricted verifier login, the libtorrent reference fixture and a private Postgres cluster. It checks missing references, local refusal of corrupt files, server rejection of a signed wrong digest and a repeat answer, recommendations, reservations, proof counts, opt-in, license revocation, republication and overload recovery.

The three EXPLAIN ANALYZE measurements include buffer counters and actual returned rows. Direct queries run under a temporary non-superuser owner inside a rolled-back transaction to match the assignment function's access to proof history. The budget query uses a real fixture key with ten held files. Activity runs under the app role. Function plans report aggregate function execution, without a breakdown of nested statements. The mixed read test runs five batches of six requests, two each for catalog, stats and activity. It then deliberately blocks the activity pool. Both activity requests must fail closed while a catalog read and signed capacity write succeed. The next activity read must recover. The test checks captured application output for sensitive markers. It does not cover production ingress, host logs or external monitoring.

The drill takes a physical backup of the synthetic cluster before removing a swarm hash and suspending a node. It replays local WAL in a second cluster to a named target after both changes. The web login must observe both revocations, the drop to 800 complete copies and a spent challenge that still rejects reuse. A capacity change after the target must be absent. This exercises recovery locally. An operator must separately verify encrypted storage, continuous archiving and retrieval from the real backup service.

### Mixed history on Windows

One local run with embedded PostgreSQL 17 returned 800 complete copies. All 30 reads succeeded with a median of 180 ms and p95 of 325 ms. The rehearsal took 43 seconds excluding build time. These measurements use synthetic data and loopback connections.

| Query | Rows | Execution ms | Shared buffer hits | Shared reads | Temp writes |
| --- | ---: | ---: | ---: | ---: | ---: |
| complete_nodes | 800 | 96.6 | 68,604 | 0 | 0 |
| fitting_snapshots | 1 | 160.2 | 105,961 | 0 | 0 |
| recent_activity | 20 | 154.9 | 140,355 | 20 | 0 |

### Earlier uniform baseline

On 2026-12-11 a clean Windows checkout with no existing dependency or build directories passed the frozen install with scripts disabled, the full suite and the rehearsal. The package store was warm. The disposable server used embedded PostgreSQL 17. That first plan check used the migration superuser and an empty assignment identity. Of the 100,000 historical passes, 40,000 were inside the latest 30 days.

| Query | Rows | Execution ms | Shared buffer hits | Shared reads | Temp writes |
| --- | ---: | ---: | ---: | ---: | ---: |
| complete_nodes | 1,000 | 77.4 | 64,038 | 0 | 0 |
| fitting_snapshots | 1 | 149.9 | 101,342 | 0 | 0 |
| recent_activity | 20 | 150.2 | 131,382 | 54 | 0 |

All 30 mixed reads passed. Median latency was 173 ms and p95 was 303 ms. Both blocked activity reads returned 503, the concurrent catalog and signed write succeeded, and activity recovered after unlocking. Rehearsal duration was 35 seconds excluding the preceding install and build. These are single-machine observations on two models, with no network latency beyond loopback. Repeat with representative data and concurrent users before sizing a service. Neither hosted CI nor production infrastructure was exercised.
