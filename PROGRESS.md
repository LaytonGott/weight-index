# Progress

## Baseline

- `7329a78` Phase 1 workspace, ingestion and migrations.
- `31faf57` Opus review fixes for history, trusted timing and proof-derived counts.
- `2131f27` License-gated retrieval projection and opt-in protections. No API routes or operational CLI yet.

## Execution log

- T-14 | `b7e84af` reviewed, `0ab30b4` complete. Applied Apache-2.0 to the original code and checked the official license hash and pnpm and Cargo declarations. Model terms are unchanged. Opus found no blockers. Added the past timestamp case and clearer diagnostics after a second rollover in the real Postgres test. Production auth is unchanged. Policy, typecheck, lint, 35 TypeScript tests, 16 Rust tests, formatting, Clippy, two Chromium checks and the release rehearsal passed. The deployment commands applied 24 migrations and imported 15 snapshots with 620 file records from public Hugging Face metadata in a disposable database.

- T-13 | `73b29f9` reviewed, `fefd6d0` complete. Opus found gaps in the web role checks, negative tests and recovery guidance. Enforced the grant allowlist, pinned pg, tested signed corrupt answers and replay, and restored a physical backup to a named WAL target. The final Windows run passed preflight, frozen install, policy, typecheck, lint, 34 TypeScript tests, 16 Rust tests, formatting, Clippy, two Chromium checks and the release rehearsal. With 100,000 historical outcomes, the 30 local reads had a 178 ms median and 310 ms p95. See [operations](docs/OPERATIONS.md) for limits and recovery. Hosted CI, production backups and ingress remain untested.

- T-12 | `11ef6d2` reviewed, `e37e273` complete. Added contributor guidance, templates and policy checks. Opus found gaps in install, workspace, routing and test guards. CI now checks inputs before pnpm setup and disables install hooks. Added negative fixtures, base selection tests and migration append coverage. Full local suite passed (33 TS, 16 Windows Rust, 2 dashboard checks). Hosted CI and branch protection remain external.

- T-11 | `ecf9472` reviewed, `a039a83` complete. Signed opt-in, rotating profile IDs and day-level proof activity. Opus found test gaps and contention risks. Isolated the activity pool, removed repeat status locks, kept the feed stable during polling and verified concurrent CLI conflicts, historical renewals, filtering before limits and unchanged totals. All checks passed (28 TS, 16 Windows Rust, 2 dashboard checks). Similar activity can link successive IDs.

- T-10 | `47be7e2` reviewed, `1173257` complete. Added a responsive registry, proof metrics, pinned manifests and CLI guidance. Opus flagged clipboard activation and keyboard focus. Start clipboard writes on tap with a promise gated by fresh permission. Tested paging, permission loss, replacement commits, denied reads and mobile bounds. Full suite passed including two dashboard tests against Chromium and temporary Postgres. Safari hardware remains untested.

- T-09 | `1eca8ba` reviewed, `5aad126` complete. Opus confirmed the policy and locking boundaries. Required live counts in the projection, tested stale, suspended and incomplete reporters, grants, malformed requests and CLI error mapping. An offline libtorrent 2.0.12 fixture matched the verifier for five boundary files. Full suite and build passed (25 TypeScript, 15 Windows Rust). No real swarm traffic. Only the documented strict metadata profile qualifies.

- T-08 | `760f28b` reviewed, `e642d25` complete. Opus found repeated coverage scans and missing tests. Materialized coverage once per fit query. Tested ten plans, suspension and capacity changes, escaped fields, missing checksums, oversized manifests and protected renewal draws. Full suite and build passed (23 TypeScript, 14 Windows Rust). Three copies is a planning target. Unplanned proofs can exceed it.

- T-07 | `6a8b0d4` reviewed, `4a8e372` complete. Opus flagged renewal depletion, scheduling drift and hostile response coverage. Added seven-day server cooldown, bounded wall-clock scheduling, redirect and adversarial manifest tests. Windows test teardown now retries busy temporary directories. Full suite and build passed (22 TypeScript, 14 Windows Rust, 15 Ubuntu Rust). Short real scheduler runs and historical database fixtures cover timing. Multi-week waits were not run.

- T-06 | `b8dc031` reviewed, `a5faf57` complete. Opus flagged growing public read costs and missing validation. Isolated catalog connections, indexed and limited recent evidence, checked replacement snapshots, and added strict paginated manifest fixtures. Typecheck, lint, 21 TypeScript tests, 11 Rust tests, formatting, Clippy and production build passed. Large-history measurements remain in T-13.

- T-05 | `d033eaa` reviewed, `49d0672` complete. Opus flagged bank depletion, role testing and lifecycle gaps. Added capacity limits, backoff, a renewal reserve and cross-key quotas. Native Postgres tests use a separate non-admin login and check races, expired claims, forged matches and verifier restrictions. All checks and build passed (19 TypeScript, 9 Rust). Free identities can still exhaust a finite bank. Revisit seeding lock order in T-09.

- T-04 | `49fcc85` reviewed, `545fd1a` complete. Opus identified missing role isolation, chunk and randomness coverage, and negative cases. Added scoped database grants, batch limits, forced multi-read samples, conflicting checksum and malformed manifest tests. Verified the app cannot read or insert trusted digests. Full suite passed (16 TypeScript, 8 Rust).

- T-03 | `e3b531a` reviewed, `71721f3` complete. Opus identified shared quota abuse and missing boundary tests. Registration now commits the receipt and node together. Twenty real signed requests took exactly five available slots. Added atomic key creation, route error coverage and CI build gates. Windows passed 14 TypeScript tests, 8 Rust tests, lint, typecheck, format, Clippy and build. Ubuntu passed 9 Rust tests and Clippy. Free keys still cannot establish distinct operators.

- T-02 | `4fbe52f` reviewed, `6447132` complete. Opus verified the signing vector. Bounded database lock waits, added a 12-request contention case, receipt retention and quota boundary checks, strict signature and shared origin tests. Native Postgres starts after initialization with a freshly selected loopback port. All checks passed (11 TypeScript, 7 Rust).

- T-01 · `14233be` reviewed, `fdf80c7` complete. Opus independently confirmed five vectors and found no blockers. Addressed all four test notes with invalid fixture counts, explicit integer failures, independent size floor, boundary mutations and real device and directory handles. All checks passed (8 TypeScript, 5 Rust).

2026-12-11. Selected key-only authentication and a private, offline challenge bank. Removing GitHub login avoids handle reassignment. Keeping trusted reference generation separate from the public server removes user-controlled origin requests. T-01 starts with a shared proof format before either client or API can diverge.
