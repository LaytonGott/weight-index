# weight-index architecture

weight-index is a free, open-source registry that coordinates and verifies the preservation of open-weight AI models. It answers one question: **for this exact model snapshot, how many independent nodes recently passed spot checks on every nonempty file?**

It is a ledger, not a mirror. See the hard rules in `AGENTS.md`.

## Scope

**In scope**

- Model metadata (name, publisher, origin country, license type, Hugging Face repo id).
- Immutable snapshots pinned to a Hugging Face commit hash (40 hex chars).
- Per-file path, size and SHA-256 checksum for each snapshot.
- Node registration by immutable Ed25519 public key.
- Random byte range challenges that prove a node holds a file.
- Verified independent backup counts and public stats.
- Optional, license-gated BitTorrent discovery, so people can download a model from each other when its publisher or host is gone.

**Out of scope, permanently**

- Hosting, caching, serving, proxying or relaying weight bytes.
- Running a tracker, peer lists, registry participation in DHT or swarms, torrent file hosting and IPFS pins.
- Any PII: emails, real names, IP addresses, locations, user agents, private hostnames. Advertised public mirror domains are permitted.

## Repository layout

```
weight-index/
  pnpm-workspace.yaml
  package.json          root scripts: typecheck, lint, test
  apps/
    web/                Next.js App Router + Tailwind CSS
      app/
        page.tsx        public registry: models, snapshots, backup counts
        api/
          nodes/register/route.ts
          challenges/request/route.ts
          challenges/verify/route.ts
          models/route.ts
          stats/route.ts
      lib/              auth, challenge logic, digest helpers
  packages/
    db/
      schema.ts         Drizzle Postgres schema (source of truth)
      migrations/       drizzle-kit output
  cli/                  Rust node client
    Cargo.toml
    src/
  docs/
    ARCHITECTURE.md
```

- `apps/web` uses the database package for registration, capacity and challenge handling. It also serves the public catalog and signed assignment routes. The metadata importer also writes to Postgres.
- `cli/` talks to the web app only over the HTTP API below. It never sends file bytes.

## Data model

Defined in `packages/db/schema.ts`.

| Table | Purpose |
|---|---|
| `models` | Hugging Face repo id, display name, publisher, `origin_country` (publisher ISO country code), `license_type`, `current_hf_commit_sha`, `redistribution_allowed`, nullable `bt_v2_infohash` and `active_seeders`. A shared torrent also sets `bt_v1_infohash`, `bt_piece_length` and `bt_trackers` together. `bt_layout` is `openface` for that naming and null for the plain one. |
| `model_snapshots` | One row per (model, Hugging Face commit). Records `license_type`, `license_name` and `origin_country` at ingestion. Immutable once `sealed_at` is set. |
| `model_files` | One row per file in a snapshot: path, size, `is_lfs`, SHA-256 (nullable), git blob SHA-1 for non-LFS files. Immutable once its snapshot is sealed. |
| `file_checksums` | One optional SHA-256 per sealed non-LFS file, append-only and writable only by a trusted verifier. |
| `nodes` | Ed25519 keys identify nodes. Legacy handle-only rows are retired. The declared `capacity_bytes` budget never counts as verified storage. |
| `profile_settings` | Private per-node revision token, nullable random public ID and start of consent. No public mapping to a key. |
| `write_receipts` | Short-lived, unique (public key, request nonce) entries with database acceptance times for replay defense and quotas, including registration. |
| `seeding_leases` | One signed report per node and revision, bound to the published hash for one hour. |
| `reservations` | One time-limited storage plan per node and exact snapshot. Only private assignment functions access plans. |
| `node_backups` | A node's claim to hold one file, its verification state, its opt-in flag `is_seeding` (default false) and nullable `withdrawn_at`. |
| `verification_challenges` | Challenge bank and issued challenges, with trusted expected digest and outcome. |

### Snapshots and checksums

- A snapshot is created from the Hugging Face API for one exact commit (`/api/models/{repo}/tree/{commit}` or equivalent). Branch names like `main` are resolved to a commit first and never stored as the pin.
- **LFS files**: the Hugging Face LFS pointer carries the file's SHA-256 (`lfs.sha256` in the revision API, `lfs.oid` in the tree API) and size. We store it as `sha256` with `sha256_source = 'hf_lfs'`.
- **Non-LFS files** (config.json, tokenizer files, README): Hugging Face exposes only the git blob SHA-1. We store that in `git_blob_sha1` and leave `sha256 = NULL`. The private importer verifies the pinned Git blob and appends its SHA-256 to file_checksums. Sealed rows never change. We never invent, guess or accept a node's claimed SHA-256.
- A Git blob SHA-1 check is a consistency check against the pinned commit. It has no collision detection. The operator must independently trust the provenance of the originals before computing supplemental SHA-256 values.
- After sealing, a verifier that validates the pinned Git blob may append a SHA-256 in `file_checksums`. Read `coalesce(model_files.sha256, file_checksums.sha256)` with a left join. Only the verifier role may insert supplemental hashes.
- The model row holds the latest observed metadata. Use snapshot fields for historical license information. Repository IDs cannot change.
- Sealing a snapshot freezes it. Database triggers in the migration reject late file inserts, moves, `UPDATE` and `DELETE` on sealed `model_snapshots` and their `model_files`. A new upstream commit becomes a new snapshot.

## Community retrieval

The registry hosts zero weights and runs zero trackers. A contributor can choose to share a specific revision with `weight-index share` or an external BitTorrent client. Nothing is shared until they start it. Participation exposes network addresses to other peers. The registry never collects these addresses. Cold backups are the default.

1. Ingestion sets `redistribution_allowed` to true only for a single explicit `mit`, `apache-2.0`, `bsd-2-clause` or `bsd-3-clause` declaration. A matching Hugging Face license tag can supply a missing declaration. A license with conditions also qualifies when the model contains a `LICENSE` file whose Git blob hash matches a reviewed text in `packages/db/licenses.ts` under the declared name. The name alone never qualifies. Missing, ambiguous, conflicting, other custom and gated cases default to false. This flag is a metadata filter. Contributors still need to check the exact terms and preserve required notices.
   To review a text, read all of it. It must let anyone share copies, and every notice it asks to travel with a copy must already be in the model. Add its hashes, its main limits in plain words and an exact copy in `apps/web/public/licenses`, and extend `models_redistribution_license` if the name is new. Gemma's terms fail this check, because they need a notice file that the models do not include. Llama's ask for a notice file that Meta's own copies lack, so they stay out until the owner decides.
2. A trusted publisher must independently validate the torrent against the complete sealed snapshot before setting its hash. Store the full [BEP 52](https://www.bittorrent.org/beps/bep_0052.html) SHA-256 of the bencoded info dictionary as 64 lowercase hex characters. File checksums and the Git commit cannot supply this value. Ingestion leaves it null until validated.
3. Only API endpoints may expose hashes or magnets. Use `publicRetrieval(model, snapshot, liveCount)` from `@weight-index/db/retrieval`. Omit both fields unless `redistribution_allowed = true`, the sealed snapshot matches the current commit and license, and the hash is valid. The `magnet` field stays exactly `magnet:?xt=urn:btmh:1220<hash>` per [BEP 9](https://www.bittorrent.org/beps/bep_0009.html), because released clients check it. A shared torrent adds the `swarm` object described below, whose magnet may name published trackers. Never include peer addresses. Never serialize a raw model row or cache a retrieval response across policy changes.
4. Changes to the commit, license or permission clear the swarm. Removing or replacing the hash resets the opt-ins and count. Revocation stops registry discovery but cannot recall magnets already shared elsewhere.
5. The catalog reads `active_seeders` from the `live_seeders` view. The legacy stored counter is ignored. Count one current report per active key per snapshot only with complete recent proof coverage. A report expires after one hour. The `is_seeding` flag records opt-in intent and may remain set after expiry. Neither field is proof of storage or reachability. Reports never reserve capacity.

### Offline swarm publication

Run the verifier in a private environment with read-only originals and a trusted local metainfo path. Verify publisher terms and all notices separately. Only the verifier role can call the publication function among the runtime roles. It is trusted to run validation. The database rechecks eligibility on publication, rejects swapping an existing hash and allows revocation. Treat this role as sensitive as the private proof generator.

The supported [BEP 52](https://www.bittorrent.org/beps/bep_0052.html) profile has exactly two top-level keys, `info` and `piece layers`. Use a pure v2 file tree of exact manifest paths without a wrapper directory. Set `name` to the repository component after the slash, `meta version` to 2 and `piece length` to 1048576. Each file uses only `length` and, for nonempty files, `pieces root`. Other optional metadata, including creation dates, trackers, web seeds and hybrid keys, is rejected. To prepare compatible metadata offline with libtorrent 2, use a directory named after the repository, add its files to a file storage object, select v2-only mode and a 1 MiB piece length, and hash the files locally. From the generated dictionary retain only `info` and `piece layers`, then bencode it. Check the final file with the verifier before sharing. The synthetic `fixtures/bep52.json` reference uses libtorrent 2.0.12 and records each filename with its byte length and repeated byte value.

The verifier reconstructs canonical bencoding from the sealed snapshot while checking trusted SHA-256 for every local file. It hashes 16 KiB blocks, pads with zero hashes and omits padding-only piece hashes. It compares the whole metainfo in constant time for equal lengths. Only SHA-256 of the encoded info dictionary is published. No bytes or metadata files go to the web app. Bound inputs to 10,000 files, 128 path components and 32 MiB of metainfo, with a separate conservative memory budget for piece hashes and paths.

### Shared torrents

Many models already have a torrent with people sharing it. Joining that swarm is better than starting an empty one, but only for exactly the same files. `pnpm swarm shared <snapshot> <root> <metainfo>` lists such a torrent. The verifier rebuilds the whole info dictionary from local originals that match every trusted SHA-256 and requires identical bytes, so a renamed, added, missing or changed file fails. Everything outside `info` is ignored except tracker addresses. Only `udp`, `http` and `https` URLs with a public DNS name and the path `/announce` are kept, at most four.

Two layouts are supported. Both carry version 1 and version 2 of the format together. The torrent's name picks which one the verifier rebuilds, and the byte comparison decides.

In the plain layout `name` is the repository with `/` replaced by `__`. Files follow the byte order of their path components. Every file starts on a new piece, and the gap before it is an entry with attribute `p` and path `.pad/<file number>-<length>`. The piece length is a power of two from 1 MiB to 64 MiB. `.gitattributes` is left out, because it holds only Git settings and existing torrents do not include it. No other file may be absent.

The OpenFace 1.0 layout differs in three ways. `name` is the repository with `/` replaced by `--`, then `@` and the first 12 characters of the commit. Every file is included. A gap is named `.pad/<length>`, and the last file with any content has none after it. OpenFace 1.1 torrents are not supported.

`cli/src/torrent.rs` and `packages/db/scripts/torrent.ts` build both layouts and must stay byte-for-byte identical. Both read `fixtures/hybrid.json` and `fixtures/openface.json`, which separate programs generated. The second program also reproduces the vectors OpenFace publishes for this layout.

Some models are too big to keep on the verifier machine even briefly. `pnpm swarm job <snapshot> <metainfo>` prints the public file list, and `packages/db/scripts/remote_check.py` reads those files from Hugging Face on another computer without storing them. That computer needs no credentials and gets no database access. It is not told any checksum or hash we expect. It prints the SHA-256 of every file and both hashes of the description it rebuilt. `pnpm swarm checked <snapshot> <output> <metainfo>` then runs on the verifier machine. It lists the torrent only if the file list, sizes and checksums match the sealed snapshot exactly, and both hashes match the supplied torrent. Before that it rebuilds the whole description from our own file list and the hashes inside the torrent, so names, sizes, padding, extra files and extra keys never depend on the other computer. This supports the OpenFace 1.0 layout only.

This is a trust boundary. The operator trusts the other computer to run the script unchanged. A dishonest one could copy the public checksums and hashes and approve a torrent whose hashes belong to other contents. Use only a machine the operator controls, such as a private cloud session. Never accept output from a contributor.

An eligible snapshot with a shared torrent has `swarm`: `bt_v1_infohash` (40 lowercase hex), `name`, `piece_length`, `trackers` and `magnet`. The magnet is `magnet:?xt=urn:btih:<v1>&xt=urn:btmh:1220<v2>&dn=<name>` followed by `&tr=<encoded URL>` for each tracker, in order. Clients rebuild it from the other fields and refuse any difference. They accept only the two names above for this repository and commit. A missing `name` means the plain one. A change of hash, commit, license or permission clears all of it through database triggers.

`GET /api/sharing?snapshot_id=<uuid>` returns `snapshot_id`, `sharing` and `checked_at`. `sharing` is the largest number of full copies any reviewed tracker reports, or null if none answered. The server requests the tracker's totals page, which contains counts and no addresses. This does not join the swarm. It contacts only the exact totals pages listed in `packages/db/sharing.ts`, because a public name can point at a private address. Other published trackers still work for downloads but are never contacted for a count. Adding one is a trust boundary change, and the source policy pins the list. The count includes people who came from other sites. One person may be counted twice, and nothing in it proves possession. Responses are cached for five minutes, or one minute when unknown. A snapshot without an eligible shared torrent returns 404.

`weight-index pull` tries mirrors, then Hugging Face. If both fail and a shared torrent exists, it asks before connecting to other people. `--torrent` goes to them first. It checks that the torrent lists only manifest files with exact sizes, downloads into `.weight-index-swarm` inside the output folder with uploads disabled, and moves a file out only after its SHA-256 matches. The version 1 hash is SHA-1, so it only finds the torrent. SHA-256 decides what is kept.

`weight-index share` checks every file, rebuilds the torrent locally and compares both hashes before any connection. It therefore works even when nobody else is sharing. It asks first unless `--yes` is given, opens files read-only and stops when the command ends. `--open-port` asks the router to accept incoming connections. No key is needed and nothing is reported to the registry. The BitTorrent engine is the `librqbit` crate, pinned to an exact version. Review its updates as a trust boundary change. Peers, trackers and the DHT see the contributor's IP address.

## Challenge protocol: random byte range

Goal: prove a node holds a file's exact bytes without the node uploading them.

### Exchange

1. Node asks for a challenge (`POST /api/challenges/request`).
2. Server replies with `challenge_id`, `file_id`, `offset`, `length`, `nonce`, `expires_at`.
3. Node reads `length` bytes from its local copy starting at `offset` and computes

   ```
   digest = SHA-256( nonce_bytes || file_bytes[offset .. offset + length) )
   ```

   - `nonce_bytes`: the 32 raw bytes decoded from the hex `nonce`, prepended (not appended).
   - `file_bytes[...]`: exactly `length` bytes. If `offset + length` exceeds the file, the challenge is invalid; the server never issues one.
   - Output: lowercase hex, 64 chars.
4. Node submits `digest` (`POST /api/challenges/verify`), signed with its Ed25519 key.
5. Inside one transaction, Postgres locks the active identity and the issued row and supplies only SHA-256 of the decoded expected digest. The Node.js app compares it with SHA-256 of the decoded answer using `timingSafeEqual`. Postgres independently checks all 32 answer bytes, the deadline and the node assigned to the key supplied by the app. The app authenticates that key. A compromised app login could request or fail proofs on a node's behalf. Only a timely match can pass. The challenge and file claim change together. The comparison token never goes to clients.

### Parameters

- `nonce`: 32 bytes from a CSPRNG, single-use, unique across all challenges.
- `length`: 4 KiB to 1 MiB, capped at the file size. For smaller files challenge the whole file. Empty files have no bytes to challenge. Only sealed files are eligible. `offset`: uniform random in `[0, size_bytes - length]`.
- Postgres sets issue and response times from its wall clock. Omit timestamps when issuing or answering. After 10 minutes transition to `expired` and return failure. Never accept client times. Challenge history is retained.
- A node gets at most one open challenge per file and one issuance per file in ten minutes. A new request closes an expired challenge before looking for another reference. Inactive nodes cannot request or answer. After the ten-minute issuance limit, a latest pass less than 168 hours old returns `429 recent_pass` and consumes no reference. The CLI retains this pass when resuming. A renewal moves the claim to `claimed` until the answer arrives.
- Count open claims and recent verified files against declared capacity. At most four outstanding challenges and failures or expiries from the last hour combined are allowed per key. After failure wait ten minutes per file, doubling after each consecutive failure up to 640 minutes.
- Without a pass on the file in the last 30 days, a key cannot draw after eight issuances in ten minutes or take the final reference while a recent holder exists. These limits slow depletion. Free keys and self-reported capacity cannot eliminate it.
- Integers must be exact across clients (at most 2^53 - 1). Validate against the pinned manifest before reading. The Rust proof function accepts an already-open regular file, checks its size and reads exactly the requested range. TypeScript hashes an exact-length slice supplied by the trusted reader. A short read fails. Neither helper resolves remote paths.

### The expected digest cannot come from the file checksum

A whole-file checksum cannot supply the nonce-prefixed digest of a range. Only the private verifier may create trusted references. The public app has no fetch path, file access or permission to insert reference digests.

Run `pnpm bank <snapshot-uuid> <absolute-directory> [depth]` on a trusted machine with read-only local originals for the pinned commit. Use a dedicated database connection. The directory must be isolated from concurrent writers. No Hugging Face requests or peer connections occur.

Migration 0009 creates separate NOLOGIN roles on a dedicated cluster. Only the verifier role among these two may insert reference digests or supplemental checksums. The app role cannot read private challenge rows directly. Assign the roles to separate non-owner logins without other grants. Role isolation depends on using those logins. The verifier rejects more than 10,000 files or 100,000 new challenge rows per transaction.

1. Read the sealed manifest, reject unsafe paths and links, and check the identity and size of each opened regular file. Windows relies on canonical path, file identity and reparse-point checks in the operator-controlled tree because Node lacks O_NOFOLLOW there. Stream every file once, including empty files. Validate LFS SHA-256, non-LFS Git blob SHA-1 (including the blob header) and any additional trusted SHA-256.
2. For every nonempty file, choose 1 to 500 independent 32-byte nonces and uniformly random offsets using rejection sampling. Each range covers 4096 bytes or the whole smaller file. Calculate responses from the same bytes used for full-file verification. Keep only hashes and tuples after each file.
3. Once the complete tree matches, add missing non-LFS SHA-256 records and all challenges in a single transaction. A conflict or failed insert rolls back all new records. A repeat run adds fresh tuples. No unsealed or partial snapshot is eligible.
4. The API can issue an unused bank entry only once. Do not expose the expected digest. The legacy `origin_range` schema value does not enable online fetching.

### Remote operator
The private importer reads non-LFS files (up to 64 MiB) at the sealed commit and checks their size and Git blob SHA-1 before computing supplemental SHA-256. Use pnpm ingest:hf --pinned to preserve current pins. pnpm bank:remote [owner/model] [depth] reads the same Git blobs and random 4 KiB LFS ranges, four per nonempty file by default. It publishes a complete batch atomically. Run with trusted operator access only. Neither command runs in the web app.

This mode trusts HF and its HTTPS CDN for the returned ranges. The pinned commit and linked LFS hash bind the resolver response. They cannot authenticate an individual range against a whole-file SHA-256. Require 206 with exact coordinates, size and body length. Never forward HF_TOKEN on redirects. Use the local verifier for independent full-file validation.

Migration 0024 extends verified_backup_counts with bank_ready, exposed on each catalog snapshot. It requires checksums and an unused reference per nonempty file after reserving a renewal for recent holders. It conveys no private tuples, does not reserve capacity and can change before issuance. Existing CLI clients ignore this additive field and check each challenge directly. Migration 0029 adds a partial index on passed challenges by file and response time. bank_ready checks for a recent pass on every file, and without the index each check scanned the whole challenge table. The catalog query also materializes verified_backup_counts once per statement in a CTE. Joined directly, the planner reran the view for every row, so a page took about 6 seconds and often hit the 5 second statement timeout.

Never trusted as a reference: another node's answer, a majority of nodes, the challenged node's own claim, or a digest derived from metadata.

### Fail closed

- An empty bank means **no challenge is issued**. `/api/challenges/request` returns `409 no_trusted_reference`.
- Any challenge row without `expected_digest` can only have status `unverifiable` (enforced by a DB check). It is never `banked`, `issued`, `passed` or `failed`.
- Unverifiable, expired, malformed and unsigned results never count as passes.
- Default depth is 500 per nonempty file per run. Replenish a low bank from trusted local originals. Remote replenishment also requires continued origin access.

## Backup counts

- A `node_backups` row is **verified** when its latest issued challenge passed, it passed within the last 30 days, and it has no failure since.
- A node counts toward a snapshot only if it has a verified backup of **every nonempty** file in that snapshot and there is at least one such file.
- **Verified independent backup count** for a snapshot = number of distinct active Ed25519 identities meeting that bar. Distinct keys cannot prove distinct people or hardware.
- A withdrawal ends a copy at once. Passes on challenges issued at or before `withdrawn_at` no longer count, reserve budget, allow pass reuse, or make the key a recent holder that holds back the renewal draw (in issuance, `bank_ready` and recommendations). Only a later challenge counts the copy again.
- A withdrawal does not reset the renewal cooldown. Once a key has withdrawn a file, it gets at most three draws for that file in any 168 hours (a still-valid pass made after the withdrawal is reported as `recent_pass` first, since reusing it spends no draw), so withdraw and re-prove loops cannot use up a file's finite bank. A withdrawal closes the key's checks for that snapshot that already ran out and clears the copy's failure backoff, so a fresh copy is not penalized for the deleted one. The weekly cap still applies. Migration 0030 adds withdrawals.
- Read counts from the `verified_backup_counts` view. It requires active nodes, claims and recent passes on the latest issued challenges. The claim status alone carries no authority. An open challenge disqualifies the file until it passes. Retire nodes instead of deleting them.
- Restrict writes to challenge references and outcomes to trusted services. Runtime roles must never own tables or have DDL or TRUNCATE privileges.

## Identity and auth

Every contributor write requires a signature from a 32-byte Ed25519 identity. A GitHub handle cannot create, recover or transfer authority. Private keys stay on the contributor's machine. The v2 signing format replaces the unpublished v1 draft. Reject legacy requests.

Canonical signed message (UTF-8, newline separated, no trailing newline):

```
weight-index/v2
<configured canonical registry origin>
POST
<exact API path>
<Unix timestamp in seconds>
<64 lowercase hex nonce>
<lowercase hex SHA-256 of request body>
```

Send `Authorization: Ed25519 key=<64 hex>,ts=<10 digits>,nonce=<64 hex>,sig=<128 hex>`. Use lowercase hex and a fresh random 32-byte request nonce independent of the challenge nonce. The signing fixture in `fixtures/signed-write.json` uses a synthetic seed of 32 bytes equal to 0x42.

Use the operator-configured HTTPS origin with no trailing slash. Only loopback development may use HTTP. Never infer the audience from Host or forwarded headers. Use literal lowercase API paths without queries or redirects. Bound input to 16 KiB while reading, then call `admitWrite` on the root database with the received method, target, header and exact body. Parse only the returned bytes. Resolve the returned public key to an active node for all writes except registration.

After strict verification, Postgres serializes admissions per key. It rejects timestamps more than 300 seconds from its wall clock and permits at most 120 accepted writes per rolling minute. A successful admission consumes the nonce before business logic, even if that logic later fails. Same-second writes need distinct nonces. Receipts remain for at least 11 minutes, covering both ends of the clock tolerance. Admissions prune expired receipts in bounded batches. Return 401 for invalid authentication, 409 for a replay and 429 for quota exhaustion. Database failures must fail closed.

Every new physical web database connection checks session and effective role, group membership, role flags, ownership and the allowed grants on public tables, columns and callable functions. The login may inherit the app role or select it explicitly. Keep grants on the group. Update the allowlist and tests with any migration that changes runtime access. It fixes the search path to pg_catalog, public and pg_temp. See the [operator runbook](OPERATIONS.md) for the trust boundary and recovery steps.

Logging: no request IPs, user agents or headers in logs or the database. Rate limits key on node identity.

## API contract (v2)

All bodies JSON. Errors: `{ "error": "<code>", "message": "<human text>" }`. IDs are UUIDs. Hashes are lowercase hex. Sizes and offsets are integers (bytes).

### POST /api/nodes/register

Registers the signing key with a declared storage budget. Never accept an identity from the JSON body.

The configured audience comes from `REGISTRY_ORIGIN`. Supply JSON with one integer field from 1 through 9007199254740991. Reject unknown fields, duplicate fields, exponents and fractions. Limit successful new registrations across all keys to 300 per rolling minute. Create the node and receipt in one transaction. Invalid and duplicate registrations never spend a slot. Other writes require an active key before recording a receipt. The registration budget is separate from capacity updates.

```json
{
  "capacity_bytes": 1099511627776
}
```

Response `201`:

```json
{ "node_id": "uuid", "auth_method": "ed25519", "capacity_bytes": 1099511627776, "created_at": "..." }
```

Errors: `400 invalid_capacity`, `401 unauthenticated`, `409 already_registered`, `409 replayed`, `429 rate_limited`. A lock wait over 300 ms also returns 429.

### POST /api/nodes/capacity

The signing key may change its own budget using the same JSON format. Zero pauses new assignments. Success returns 200 with the same fields as registration. Suspended, retired and unknown keys receive 401. Both routes return 400 for `invalid_target` or `invalid_json` and 503 `service_unavailable` for missing configuration or database failure. Both routes reject oversized bodies with 413 and unsupported encodings or media types with 415. Responses are never cached.

### POST /api/profile

Require a signed active key. Send `{}` to read private settings. Send `{"revision":"<private UUID>","visible":true}` to publish or false to hide. Reject duplicate or unknown fields and escaped keys. Return `200` with `revision` and nullable `profile_id`, both random UUIDs. Never publish the revision token. There is no public name or contact field. Responses are private and uncached.

Status uses one signed-write quota slot and locks the node only when creating settings. A node lock serializes changes. Every update rotates the revision, even a redundant hide. This prevents a delayed, previously unseen publish request from undoing a later hide. Repeated publish keeps the public ID and consent date. Hiding clears both. Publishing again assigns a new ID and consent date. Inactive nodes lose their settings. Normal signed-write errors apply, plus `400 invalid_profile` and `409 profile_changed`. Check status after a conflict or interrupted update.

The API verifies the signature and passes the authenticated key to a restricted database function. As with challenges, compromise of the app login could allow impersonation, including changes to profile visibility. Never give the app login to clients.

### POST /api/seeding/report

A registered key signs `snapshot_id` and `bt_v2_infohash` (64 lowercase hex characters) to report or renew a complete seed already running in an external client. The service checks current permission, hash, revision and proof coverage. Success returns 200 with `snapshot_id`, `reporting: true` and `expires_at`. The report is valid for one hour. It carries no tracker or peer data. Repeated reports from the same key replace the expiry. Hash changes, permission changes and suspension revoke prior reports.

### POST /api/seeding/stop

Sign only `snapshot_id` to withdraw your own report. Success returns 200 with `snapshot_id` and `reporting: false` even if already withdrawn. Neither endpoint controls a torrent client. Both use the signed-write admission and size limits. Errors include `400 invalid_report`, `409 seeding_unavailable` and `409 verification_required`. Responses are private, never cached and never echo hashes.

### POST /api/assignments/recommend

Sign an empty JSON object `{}` with the registered key. All assignment endpoints use the same signature, replay protection, media and size limits as challenge writes. Responses are private and never cached. Unknown, duplicate and escaped fields return `400 invalid_assignment`.

Success returns 200 with up to ten `recommendations` and the key's outstanding `reservations`. Each recommendation has `snapshot_id`, `hf_repo_id`, decimal strings `total_bytes` and `additional_bytes`, and integer `verified_copies` and `pending`. Show current sealed snapshots with complete checksums and references for missing nonempty files. Exclude complete copies, existing plans and snapshots with three verified or planned copies. The three-copy target is advisory. Unplanned proofs can increase coverage during a reservation. Every file, including empty non-LFS files, needs a trusted SHA-256 before the snapshot is recommended. The verifier supplies missing checksums. Prefer fewer copies plus pending plans, then fewer verified copies, smaller additional storage and ascending snapshot UUID. Plans lose weight linearly during their last six hours. Reference availability can change before a challenge. A reservation never grants download or seeding permission.

### POST /api/assignments/reserve

Send only `snapshot_id`. The database locks the active node and the selected revision, rechecks the fit, then issues a 48-hour plan. Success returns 201 with `reservation_id`, `snapshot_id` and `expires_at`. At most ten active plans per key. Superseded or unknown pins return `404 snapshot_not_found`. Repeats return `409 already_reserved`. Insufficient budget, unavailable proofs, complete copies and filled slots return `409 unavailable`.

Proof requests and plans use the same union of file IDs from live reservations, open unexpired challenges and recent passes. Each file consumes budget once. Reservations have no effect on proof counts. Completion, expiration and revision changes end plans. Suspending a key or shrinking its capacity below commitments cancels outstanding plans. Past proofs remain in the ledger.

### POST /api/assignments/release

Send only `reservation_id`. Success returns 200 with `released` equal to that ID. A foreign, expired or missing reservation returns `404 reservation_not_found`. A later booking gets a fresh ID, so a delayed release cannot cancel it.

### POST /api/backups/list

Sign `{}`, or `{"snapshot_id":"<uuid>"}` to also include that snapshot when the key holds or plans it. Success returns 200 with decimal strings `capacity_bytes` and `committed_bytes`, integer `total_holdings` and up to 200 `holdings`: the 100 most widely held and the 100 least held, plus the named snapshot (201 at most), sorted most widely held first. Each holding has `snapshot_id`, `hf_repo_id`, decimal strings `committed_bytes` and `total_bytes`, integer `verified_copies` (all active keys, including this one) and booleans `complete`, `current` (false when the model has no current commit), `planned` and `open_check` (an unexpired spot check is outstanding, so withdraw would return `409 challenge_open`). A holding is any snapshot with files in this key's committed budget. Responses are private and never cached. They never include other keys, nonces or digests.

### POST /api/backups/withdraw

Send `snapshot_id` when you deleted your copy. Optional `min_others` (integer 1 to 10) withdraws only while at least that many other active keys still hold a counted copy; otherwise it returns `409 too_few_copies` and changes nothing. Withdrawals of one snapshot run one at a time under a lock on the snapshot row, so racing keys cannot all pass the check. The database locks the node, ends its plan for that snapshot, marks its file claims withdrawn, clears its seeding opt-in and report, and stops counting the copy at once. Past proofs remain in the ledger. Success returns 200 with `withdrawn` equal to that ID, also when repeated. `404 backup_not_found` means the key has no claim or plan for the snapshot. `409 challenge_open` means an unexpired challenge for the snapshot is outstanding. Let it settle first, so no deleted copy can answer it. Both routes use the signed-write admission and size limits. Unknown, duplicate and escaped fields return `400 invalid_backup`.

### POST /api/challenges/request

Requests a spot check for a nonempty file in a sealed snapshot. The app role can only call restricted functions for issuance and verification. Postgres orders unused bank entries by fresh random UUIDs, locks one available entry, and assigns it together with the claim. Racing requests cannot share a reference. Both challenge routes require signed JSON. Shared errors include `400 invalid_challenge` for malformed or extra fields, `400 invalid_target`, `400 invalid_json`, `401 unauthenticated`, `409 replayed`, `409 no_trusted_reference`, `413 payload_too_large`, `415 expected_json`, `429 rate_limited` and `503 service_unavailable`.

Request:

```json
{ "file_id": "uuid" }
```

Response `200`:

```json
{
  "challenge_id": "uuid",
  "file_id": "uuid",
  "offset": 123456789,
  "length": 4096,
  "nonce": "<64 hex>",
  "expires_at": "..."
}
```

Errors: `404 file_not_found`, `409 no_trusted_reference` (fail closed), `409 challenge_open`, `409 insufficient_capacity`, `429 rate_limited`.

### POST /api/challenges/verify

Submits the answer. Auth required; must be the node the challenge was issued to.

Request:

```json
{ "challenge_id": "uuid", "digest": "<64 hex>" }
```

Response `200`:

```json
{ "challenge_id": "uuid", "result": "passed", "backup_verified": true }
```

The boolean describes the challenged file only. Wrong digests consume the challenge and return `failed` and `backup_verified: false`. Late answers return `result: "failed"` with `reason: "expired"`. Errors: `404 challenge_not_found`, `403 wrong_node`, `409 already_answered`.

### Public reads

GET and HEAD responses use `Cache-Control: no-store`. Bad, repeated or unknown parameters return `400 invalid_query`. The entire query is limited to 512 characters. A missing database or failed read returns `503 service_unavailable`. The catalog uses a separate two-connection pool. Activity has its own single connection. All three routes use the current sealed commit with at least one nonempty file. Each listed model has one current snapshot, so both counts are equal. The proof view scans the last 30 days plus the ten-minute challenge lifetime. Earlier issues cannot have a qualifying answer. A different commit on the same model has its own proof history.

Byte sizes and totals on public reads are exact decimal strings. Individual files above 9007199254740991 bytes cannot be challenged and the CLI rejects their manifest. Signed challenge offsets, lengths and capacity remain safe JSON integers. Count only complete, recent coverage from `verified_backup_counts`. Zero verified copies is critical, one or two is at risk, and three or more is healthy.

### GET /api/models

List current revisions by ascending model UUID. Use `limit` from 1 through 100 (default 25) and the previous page's `next_cursor` as an exclusive UUID lower bound in `cursor`. A null cursor ends pagination. Keep filters unchanged between pages. Each read reflects current data, so a license change takes effect on the next request.

Filter with `snapshot_id` for one current UUID, `q` for a case-insensitive literal repository substring (up to 96 ASCII letters, digits, periods, underscores, slashes or hyphens), `origin_country` for an uppercase two-letter country, `license_type` for a database license enum or `risk` for one of `critical`, `at_risk`, `healthy`. These filters are combined with AND.

```json
{
  "models": [{
    "id": "uuid", "hf_repo_id": "org/name", "display_name": "name",
    "publisher": "org", "origin_country": "US", "license_type": "mit",
    "redistribution_allowed": true, "risk": "at_risk",
    "snapshots": [{
      "id": "uuid", "hf_commit_sha": "<40 hex>", "sealed_at": "2026-12-01T00:00:00.000Z",
      "license_type": "mit", "license_name": "mit", "origin_country": "US",
      "file_count": 12, "total_bytes": "15000000000", "files_missing_sha256": 3, "bank_ready": false,
      "verified_backup_count": 2
    }]
  }],
  "next_cursor": null
}
```

The single current snapshot may also include `bt_v2_infohash`, `magnet` and `active_seeders` through the shared retrieval projection. A shared torrent adds `swarm`. A license with conditions adds `accept_license: true` and omits mirrors. Clients must then show the model's `LICENSE` and get agreement before using the link. The pages match its trusted SHA-256 to a reviewed text and show no link without a match. The registry never learns or stores who agreed. Omit all of them if the gate fails. Never expose private addresses, node identities or remaining challenge inventory.

### Community retrieval

GET /api/models/{model UUID} returns the same projected object as the list. Eligible snapshots include mirrors (up to eight verified HTTPS directory URLs) and, only with a published BEP-52 hash, magnet_uri as an alias of magnet. No mirror or magnet fields are returned for restricted, gated, custom or mismatched licenses. LFM 1.0 remains verification-only. API responses are uncached. The UI may copy a freshly checked magnet on explicit request.

POST /api/mirrors requires the existing v2 signature, replay and quota checks. Send snapshot_id, mirror_url and optional provider_label. Only advertise a public directory you control. No credentials, private hosts, query strings or redirects. HTTP 202 means pending. A new submission replaces the key's previous advertisement for this snapshot and invalidates verification. Unsupported pins return 409. The web role can submit via advertise_mirror and read active_mirrors. It cannot see the queue or publish a mirror.

Run pnpm mirror:verify <advertisement-uuid> only on a separate trusted verifier workstation with the verifier database login. Select pending IDs from snapshot_mirrors. It streams every file over HTTPS to a local digest, checks lengths and pinned SHA-256 values, and rechecks the current pin and ad identity before publishing. Recheck within seven days. The verifier and pull client require public IPv4 and reject redirects. Never run the verifier on Vercel or Neon.

pull ranks mirrors using a 64 KiB probe and retries in order. Use an isolated output directory with no concurrent writers. Network interruptions retain partial files. A successful command means all files passed local SHA-256 verification. HTTP sources see the requesting IP. No peers are contacted automatically. Registration and challenges still require a registry connection.

### GET /api/manifest

Require `snapshot_id` from the catalog. Use the same pagination rules with a file UUID cursor, ordered by file UUID using the snapshot and file ID index. Return `404 snapshot_not_found` if the pin is unknown, unsealed or superseded. Restart from the catalog if the pin changes during paging. A cursor is only a lower bound. For a full scan start without one and confirm the total file count and byte sum.

The response contains `snapshot_id`, `hf_repo_id`, `hf_commit_sha`, `files` and `next_cursor`. Each file contains only `file_id`, relative `path`, decimal `size_bytes` and `sha256`. A trusted supplemental checksum fills a missing file hash. Otherwise it remains null. Treat paths as untrusted input. See the shared Rust and TypeScript fixture in `fixtures/manifest.json`.

### GET /api/stats

No parameters. Tracked bytes sum the size of each current revision once. Verified bytes multiply each revision's bytes by its number of complete verified copies. These are sampled possession estimates. Models preserved have at least one copy. Models at risk includes critical models, so the two totals can overlap. Active seeders sum eligible reports across revisions and can count the same contributor on multiple models. Active nodes count registered active keys.

```json
{
  "models": 120, "snapshots": 120, "files": 5200,
  "tracked_bytes": "9000000000000", "verified_bytes": "17000000000000",
  "nodes": 85, "verified_backups": 210, "models_preserved": 98,
  "models_at_risk": 72, "snapshots_with_zero_verified_backups": 22,
  "active_seeders": 0, "generated_at": "2026-12-01T00:00:00.000Z"
}
```

### GET /api/activity

The only optional parameter is `profile_id`, a UUIDv4. Return `{"events":[]}` for unknown, hidden and empty profiles. Each event has exactly `profile_id`, `hf_repo_id` and `verified_day` (UTC date). Never expose a total, pagination cursor, precise time, public key, capacity or per-file history. Results are bounded to 20 current copies ordered by latest proof day descending then profile and repository. Profile filtering happens before the limit. Invalid queries return `400 invalid_query`. Reads use no-store.

The live projection requires complete current coverage under the same 30-day rules as the catalog. Every required file's most recent passing challenge must have been issued after opt-in. A failed renewal, expiry, superseded commit or opt-out removes eligibility immediately on subsequent reads. No separate event archive exists. The dashboard polls every 30 seconds only while the panel and tab are visible. Existing readers may retain already disclosed information. Public activity links model choices and dates under one pseudonym. Repeating the same set of repositories can link successive pseudonyms. Aggregate catalog counts include all eligible backups regardless of visibility and may still reveal changes in small groups.

## Public dashboard

The static page contains no catalog data. It reads all matching catalog pages from the same-origin API without cookies, redirects or caching. Refresh beside the heading reloads the catalog. The registry sorts individual revisions and displays ten per page. Each publisher variant has its own size and verified count. The summary counts a model as backed up at one verified copy. Three is the target. Activity reads network totals and their timestamp alongside the public feed, including on refresh. The totals include private backups. Active seeder reports do not confirm reachability. Docs includes recovery guidance, model submission, the catalog export and agent setup.

The storage picker at `/contribute` compares each current revision's full byte size with a whole number of decimal GB. It lists revisions with fewer than three verified copies, complete checksums and `bank_ready`, fewest copies first. A URL fragment carries the selected amount between the picker and the model page. The picker uses only the public catalog. It cannot see private plans or existing holdings, reserve space or guarantee the next challenge. The signed CLI checks the node's own capacity and current availability.

The model page shows verified coverage separately from public mirrors. File pages are pinned to the repository, snapshot and commit. View all files gives access to each trusted SHA-256 or shows a pending state. Revision details expose the repository, commit and snapshot ID. Verification commands require complete checksums, available challenges and a suitable registry origin. The setup guide converts a whole number of decimal GB to bytes and suggests enough space for the selected revision. Copying instructions never registers a key or verifies a copy. The CLI rechecks the current revision and the complete manifest.

The client discards magnet strings and infohashes after checking eligibility. Only an explicit copy action requests fresh permission for that pin. The action requires a single current match, an allowed license, the redistribution flag and an exact magnet that matches the other API fields. **Open in torrent app** makes the same check, then hands the link to the visitor's own app. Failed reads never copy old data. Changes after a successful read cannot recall previously disclosed links. The browser never starts a client, connects to peers or fetches model bytes.

## CLI verification

`verify` requests the exact snapshot summary, then checks every page against the snapshot ID, repository and commit. It requires increasing file UUIDs, unique paths, a full set of trusted checksums, exact file count and total bytes. Stop after 100 pages of at most 100 files each. Only the user chooses the root and registry. Signed writes never follow redirects.

Verify each full file before spending a reference. Reject traversal, device aliases, links, duplicate file identities and changes to identity, size or change times. Unix opens each component relative to an open directory with no-follow. Windows checks reparse points and final handle names while holding directories open. Use a dedicated, stable tree controlled by the contributor. The CLI cannot guarantee atomic snapshots of a concurrently modified filesystem.

Check the database deadline against the local clock before reading a sample. Send only the challenge ID and digest. Require a matching, positive server verdict. Pause 61 seconds between batches of 50 files to leave room under the write quota. Run 1 to 12 cycles, scheduling starts 192 to 624 hours apart by wall clock. Check time at least once per minute while awake. Unanswered challenges count as failures on expiry. Each cycle starts from a fresh pin check and full hash pass.

`use` reads the public catalog and the key's own holdings, then picks drops locally. A copy qualifies only if it is complete, current, not planned, has no open check, is not on the local in-use list (by snapshot or by repository) and at least three other keys hold it. When the node holds more than its capacity, the overage counts toward the room it must free. It refuses to drop anything when the catalog says the target has no draws left (`bank_ready` false). It withdraws each drop with `min_others` 3, so racing clients cannot leave fewer than three other copies, before printing download and verify commands. If a withdrawal fails it stops, names the copies already dropped and does not plan the model. After drops, any failed plan, including `unavailable` and network errors, returns an error and says the dropped copies stay dropped. Without drops, `unavailable` and `already_reserved` are fine. Repository ids longer than the catalog's 96-character search are searched by their first 96 characters and matched exactly. Repository ids match without regard to case, and the registry's spelling is used. It never deletes, downloads or uploads files.

## Protocol testing

- Both `pnpm test` and `cargo test` consume `fixtures/range-proof.json`. Synthetic file byte i is i modulo 251, starting at zero. The expected digests were computed independently with .NET SHA-256 on the decoded nonce followed by the selected bytes. Invalid tuples are [size, offset, length].
- Lifecycle checks must also cover unavailable references, expiry, replay, wrong node, sealed snapshots and checksum provenance. See the roadmap for implementation status.

### Catalog sync and distribution

The organization sync targets 345 pinned releases across publishers, GGUF quantizers and community builds. Existing sealed pins stay intact. When metadata lacks a declaration, consult the pinned README frontmatter. A separate DeepSeek model agreement never inherits a code license. Missing private license labels may be supplemented at model level without enabling retrieval.

GET /catalog.jsonl returns one public current revision per line, ordered by repository, with decimal sizes, SHA-256 or null per file, commit, snapshot ID, license and aggregate proof count. CDN lifetime is ten minutes. No node identities or mutable retrieval links are exported. GET /agent-setup.txt provides setup instructions. The v0.3.0 release builds five targets in read-only jobs. Only publishing receives contents write access. Review workflow changes independently and update the release policy digest. Linux uses musl, Windows links the static CRT, and macOS uses system libraries.

Model discovery and downloads

Migration 0026 adds format, variant_type, vram_gb_estimate and downloads to the mutable model projection. GET /api/models, model details and /catalog.jsonl expose these fields. The sync reads pinned metadata, leaves community origin unknown and uses publisher download counts for ranking. Format follows the manifest and variant labels follow repository names. VRAM is a rough estimate of 110% of weight size plus 1 GB, using the smallest GGUF group including its shards. Frontier Base filters major publishers with at least 30 GB of base files. Coding uses repository names.

The pull command defaults to the public registry. It checks verified mirrors first. With --magnet it offers a validated external magnet if mirrors fail, leaving retrieval to the user. See [shared torrents](#shared-torrents) for downloads from other people. Otherwise it connects directly to the pinned Hugging Face HTTPS path, following HTTPS redirects with public DNS checks. The optional --file argument selects one exact path. Every completed file must match the trusted manifest. Browser links go straight to Hugging Face and require manual hash checks. Neither path sends bytes through the registry.

## Discovery and public indexing

Migrations 0027 and 0028 add context metadata and an indexing queue. API model records include nullable kv_bytes and max_context. For standard attention the FP16 KV cost per token is four bytes times layers times KV heads times head dimension. Unknown configurations use a labeled approximation where possible. /models/<org>/<repo> groups related names by removing recognized variant suffixes. Family membership is a browsing hint only. Licenses and file hashes remain specific to a single pin.

POST /api/submit accepts a JSON string containing a repository ID signed with a disposable Ed25519 key under the existing v2 envelope. No node registration is required for this path. Two admissions per key per minute and registry-wide budgets protect the queue. No contributor IP is used. Queue leases hold a SHA-256 of the normalized ID for deduplication and expire after ten minutes. The request processes its own job immediately. HTTP 200 returns repo and status (existing or indexed). A duplicate pending request returns 409, a quota failure 429, unsupported or gated repositories 422. Only public unauthenticated metadata from the fixed Hugging Face API can be imported. The restricted procedure cannot overwrite pins or enable redistribution. Operators run bank:remote to supply the remaining trusted checksums and challenges. Review license rights separately before enabling any new retrieval.

The CLI resolves names using paginated catalog reads, then checks the full trusted manifest before matching files. Search filters the same projection. Scan uses the public JSONL export and never posts local data. Update checks the latest stable release of this repository, validates a unique matching SHA256SUMS.txt line and stages the executable beside the current binary before replacement. The checksum trusts the GitHub release publisher.
