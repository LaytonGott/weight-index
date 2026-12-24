# weight-index

A free registry for preserving open-weight models. It records Hugging Face revisions and file checksums. It never hosts, proxies or distributes model files.

People can download eligible models from each other over BitTorrent, even if the original goes offline. The registry holds no model files and runs no tracker. See [community retrieval](docs/ARCHITECTURE.md#community-retrieval) for the eligibility rules and API boundary.

The registry supports metadata import, signed registration, storage budgets, single-use verification challenges and public preservation metrics. The [API contract](docs/ARCHITECTURE.md#api-contract-v2) covers signed writes and public reads. Browse `/api/models`, page through `/api/manifest?snapshot_id=<uuid>` or check `/api/stats`. Byte totals are decimal strings. Use the CLI to verify a local snapshot.

The original weight-index code is licensed under the [Apache License, Version 2.0](LICENSE). Each model and third-party dependency keeps its own license. Listing a model grants no redistribution rights.

See [Contributing](CONTRIBUTING.md) for the review process and [Security](SECURITY.md) for private reporting.

See the [operator runbook](docs/OPERATIONS.md) for role checks, recovery and local measurements. Run `pnpm rehearse` after setup to exercise the production build and compiled CLI on disposable data.

## Local setup

Use Node.js 24.4 or newer, pnpm 10.34.10, stable Rust with rustfmt and Clippy, and PostgreSQL 16 or newer.

```sh
node packages/db/scripts/preflight.ts
pnpm install --frozen-lockfile --ignore-scripts
pnpm dev
```

Open http://127.0.0.1:3000. The dashboard reads the public APIs. Use the web login described below. If the database is unavailable, the page shows a retry option. Contributor instructions remain available.

Search by publisher or repository, then open a model to see the current commit, file checksums and verification command. The overview includes critical models in the at-risk total. The table splits these groups into zero backups and one or two backups. A seeder count reflects recent reports. Use Refresh to update counts. Models that people already share show how many are sharing now, with Download and Share buttons. Copying or opening a link checks current permission again.

## Import metadata

Create an empty local database named `weight_index` and set `DATABASE_URL` in your shell. See [.env.example](.env.example). The scripts read the process environment. For example, in PowerShell run

```powershell
$env:DATABASE_URL = 'postgresql://localhost:5432/weight_index'
pnpm db:migrate
pnpm ingest:hf
```

Migration 0009 requires a dedicated Postgres cluster and a migration account with CREATEROLE. It creates two cluster-wide NOLOGIN roles and fails if those names are taken. Grant `weight_index_app` to the web login and `weight_index_verifier` to a separate private verifier login. Use ordinary inheriting logins with no other privileges, memberships, ownership or role administration. Never run the app with the migration connection. Each new connection checks both identities, database and public schema ownership, role privileges and the exact public table, column and callable function grants. Recycle pools after grant changes.

Use migrations so the database installs the snapshot and challenge triggers. Give the importer only the table privileges it needs. Keep schema ownership and migration privileges separate. Runtime roles must have no DDL or TRUNCATE privileges. Reserve supplemental checksum inserts for the trusted verifier.

The importer discovers canonical safetensors models across 13 official publishers. Existing pins are retained. Use `pnpm ingest:hf --metadata-only` followed by `pnpm bank:remote --missing 2` for a batched sync. Country codes describe publishers. The importer calls the public Hugging Face revision API with `blobs=true` to get the main commit, model card license metadata and complete file manifest together. The private importer fetches ordinary Git files to verify their blob identities and compute supplemental SHA-256 values. Use HF_TOKEN for gated repositories you can access.

Metadata and supplemental checksums use separate transactions per model. A new commit creates a sealed snapshot. Reruns update model metadata and skip sealed revisions. A failed model leaves no partial import. The command continues and exits nonzero if any model failed. Rerun after transient failures.

LFS pointers supply SHA-256. Ordinary Git files keep their original blob SHA-1. Additional SHA-256 values are stored separately. Run `pnpm ingest:hf --pinned` to backfill existing pins. Run `pnpm bank:remote` to add four challenges per nonempty file from trusted HF origin bytes. Both commands load missing variables from the root .env. See the [remote trust boundary](docs/ARCHITECTURE.md#remote-operator). Each snapshot preserves the license and publisher country observed at import. License labels reflect upstream metadata and may be unknown. Check the publisher's terms for the exact revision before using a model. Registry inclusion grants no rights.

## Register a node

After migrations, start the web app with `DATABASE_URL` and `REGISTRY_ORIGIN` set in its process environment. For local development use `http://127.0.0.1:3000` as the origin. Use HTTPS elsewhere. Run these commands in a second terminal.

```sh
weight-index init
weight-index register --registry http://127.0.0.1:3000 --bytes 5000000000
weight-index capacity --registry http://127.0.0.1:3000 --bytes 0
```

The example registers a 5 GB budget, then pauses new assignments. A budget is a declaration. No storage is allocated or verified by registration.

The private identity defaults to `.weight-index.key` in your home directory. Use `--key PATH` for a different private location. Never put keys in source control. Windows encrypts the seed for the current Windows account with DPAPI. Unix uses an owner-only file, so keep the directory private too. Losing the key means losing access to that identity. A GitHub handle cannot restore it.

## Find a snapshot that needs a copy

After registration, keep a positive storage budget. Run the following commands with the same key. Choose a snapshot from the recommendations. Use the returned reservation UUID to release it if your plans change.

```sh
weight-index recommend --registry http://127.0.0.1:3000
weight-index reserve --registry http://127.0.0.1:3000 --snapshot <snapshot-uuid>
weight-index release --registry http://127.0.0.1:3000 --reservation <reservation-uuid>
```

A reservation sets aside space in your declared budget for 48 hours. It does not allocate disk space, fetch files, grant redistribution rights or count as verification. Check the publisher's terms yourself. Run `recommend` again to see outstanding plans. Reducing capacity below the committed amount cancels outstanding reservations. You can also verify a copy without reserving it.

## Run the models you use from your node

Models you run can count as copies. When your budget is full, `use` frees room by dropping copies that at least three other keys also hold. It never offers your only copy, a copy with too few other holders, a planned model or a model you marked in use.

```sh
cargo run --locked -- holdings --registry http://127.0.0.1:3000
cargo run --locked -- use --registry http://127.0.0.1:3000 --root <node-folder> <org/name>
cargo run --locked -- unuse <org/name>
cargo run --locked -- withdraw --registry http://127.0.0.1:3000 --snapshot <snapshot-uuid>
```

`use` shows the plan and asks before dropping anything. Each drop tells the registry first, so the copy stops counting at once. Then delete that folder yourself. The CLI never deletes or downloads files. It prints the `hf download` command for the exact commit and the `verify` command to run afterwards. Use `--local-dir` downloads: verification refuses links, so it cannot read the regular Hugging Face cache. The in-use list stays on your machine next to the key and is never sent.

Run `withdraw` whenever you delete a copy outside `use`. Only checks issued after a withdrawal count that copy again. Seeding stays opt-in and license-gated as described below.

## Verify a local snapshot

Use a registered key with enough capacity and a trusted registry. Choose a current snapshot UUID from `/api/models`. Put only that revision's files in a dedicated, read-only directory. Keep keys and personal files elsewhere. The CLI needs a trusted SHA-256 for every file and an available challenge for each nonempty file.

```sh
weight-index verify --registry http://127.0.0.1:3000 --snapshot <snapshot-uuid> --root <directory>
```

One run streams the entire local snapshot through SHA-256 before requesting any challenges. It sends file IDs and signed answers, never file bytes or local paths. Do not move or edit the files during verification. Symlinks, junctions and hard links are rejected. Use a local disk with stable file IDs and change timestamps.

For bounded renewals add `--cycles 3 --interval-hours 504`. This runs once now and twice more with 21 days between runs. Choose 192 to 624 hours between cycle starts. Keep the process running and the directory stable. On Windows the directory handle restricts writes and renames during the wait. A failed cycle stops the command. An issued challenge left unanswered counts as a failure on expiry. After the initial ten-minute limit the CLI reuses passes younger than seven days. Wait for open challenges and rate limits to clear before retrying. For a missing trusted checksum or empty bank, contact the registry operator.

## Optional public profile

Your profile starts private. From a registered node, check your setting, publish future proofs or hide your profile with the corresponding command. Replace the loopback origin when using a trusted remote registry.

```sh
weight-index profile status --registry http://127.0.0.1:3000
weight-index profile publish --registry http://127.0.0.1:3000
weight-index profile hide --registry http://127.0.0.1:3000
```

Publishing links a random ID to the repositories you verify and the UTC dates of your proofs. All required file challenges must start after you opt in. Open **Recent activity** on the dashboard and select a contributor to see up to 20 current backups. The panel refreshes every 30 seconds while visible. Hiding removes public attribution on the next read. Others may have saved earlier results. Publishing again starts with a different ID. Similar model choices and dates could link it to the old ID. Status checks use one signed request. Publishing or hiding uses two. Profile visibility never changes preservation counts.

## Download from people, and share

Models that people share show **Download** and **Share** on their page. Both open the model in your own torrent app. Torrent apps also share what they download until you remove it. Other people, public trackers and a public lookup network can see your IP address.

Some licenses have conditions. The page shows the main limits and the full text, and the button says **Agree and download**. No account is needed and nobody records who agreed. The tool does not download these models yet.

Model owners can [request a removal](https://weight-index-sandy.vercel.app/takedown).

`weight-index share` and `pull --torrent` are in the source but not in a release. They still need an independent security review, so do not use them yet.

## Report an external seed

Seeding is optional. A public DHT exposes your network address to other peers. Check the exact publisher terms and required notices before sharing. Use your own BitTorrent v2 client only for eligible files. The registry never starts, stops or contacts a torrent client.

After verifying the entire snapshot, report only a complete seed that is already running. Match the full v2 infohash shown by your external client to the current catalog entry.

```sh
weight-index report-seeding --registry http://127.0.0.1:3000 --snapshot <snapshot-uuid> --infohash <64-lowercase-hex>
weight-index stop-seeding --registry http://127.0.0.1:3000 --snapshot <snapshot-uuid>
```

Reports expire after one hour. Renew only while sharing. Withdraw the report and stop the external client separately when finished. Counts reflect current reports by verified keys. They cannot confirm network reachability.

## Publish a verified swarm as an operator

Use the offline verifier role and trusted originals after building the challenge bank. On the verifier machine, supply a tracker-free v2 metainfo file prepared independently. Only the strict [supported profile](docs/ARCHITECTURE.md#offline-swarm-publication) qualifies. Nothing copies this file into the registry. To list a torrent that people already share, use `shared` instead of `publish`. The verifier rebuilds it from your originals and lists it only if every byte agrees. If the originals are too big for the verifier machine, use `job` and `checked` to do the reading on another computer you trust. See [shared torrents](docs/ARCHITECTURE.md#shared-torrents).

```sh
pnpm swarm publish <snapshot-uuid> <absolute-private-directory> <absolute-metainfo-file>
pnpm swarm shared <snapshot-uuid> <absolute-private-directory> <absolute-metainfo-file>
pnpm swarm revoke <snapshot-uuid>

# Or read the originals on another computer
pnpm --silent swarm job <snapshot-uuid> <absolute-metainfo-file> > job.json
python3 remote_check.py "$(cat job.json)" > output.log   # packages/db/scripts/remote_check.py, on that computer
pnpm swarm checked <snapshot-uuid> <absolute-output-log> <absolute-metainfo-file>
```

Revoke before changing a published hash. This removes discovery from the registry. It cannot recall links that other people already received.

## Create trusted challenges

Only the private verifier operator runs this command. Use a dedicated Postgres role with access to sealed manifests and permission to insert challenge and checksum records. Keep the original files off the web server. Supply an absolute path to a private, read-only directory containing the exact paths at the pinned revision. No other process should be able to modify this tree. Use regular files without symlinks, junctions or hard links.

```sh
pnpm bank <snapshot-uuid> <absolute-directory> [depth]
```

Choose the snapshot UUID from `model_snapshots` by repository and commit. The command validates the entire snapshot locally and only writes checksums and private proof metadata. Depth is the number of new challenges per nonempty file from 1 to 500 (default 500). Each successful rerun adds a fresh batch. A run accepts at most 10,000 files and 100,000 new challenges. Reduce depth for large manifests. Never log database statements or parameters containing the bank. See [the verification protocol](docs/ARCHITECTURE.md#challenge-protocol-random-byte-range).

## Checks

```sh
pnpm policy
pnpm typecheck
pnpm lint
pnpm test
pnpm --filter @weight-index/db exec playwright install chromium --only-shell
pnpm test:browser
pnpm rehearse
cargo fmt --check
cargo clippy --locked -- -D warnings
cargo test --locked
```

The browser test builds the production bundle first. It starts the built app on loopback with a disposable database and an isolated headless Chromium session. Catalog read errors are expected while the test revokes database access and checks recovery.

Tests use PGlite for isolated fixtures and a temporary native Postgres 17 cluster for concurrent writes. Run as a non-root user with loopback available. The native fixture chooses a free local port and random password. To also check live Hugging Face metadata and reimport each revision in memory, run `pnpm --filter @weight-index/db exec tsx scripts/check-live.ts`. Neither check uses your configured database.

After a schema change, run `pnpm db:generate`, review the migration and test it. See [AGENTS.md](AGENTS.md) for contribution rules.

## Retrieve an eligible snapshot

Use a private, dedicated output directory. Install the CLI with `cargo install --locked --path cli`.

```sh
weight-index search Qwen --vram 12 --gguf
weight-index pull unsloth/Qwen3-32B-GGUF "*Q4_K_M*.gguf"
weight-index scan
weight-index update --check
weight-index update
weight-index pull --registry <origin> --snapshot <uuid> --out <directory>
weight-index advertise-mirror --registry <origin> --snapshot <uuid> --url <public-https-directory>
```

Pull needs no node key. It contacts verified public mirrors directly and checks each SHA-256. Retry interrupted transfers with the same directory. If mirrors fail it downloads directly from the pinned Hugging Face revision. Use `--file <path>` for one file, or `--magnet` to print an available magnet for an external client before falling back to Hugging Face. Run a BitTorrent client only if you choose to share your address with peers.

Advertising requires a registered key and explicit permission to redistribute. Mirror operators must serve the exact manifest paths relative to the directory. An independent verifier must approve the bytes before the address appears. See [community retrieval](docs/ARCHITECTURE.md#community-retrieval).

## Public catalog and installers

Download a checksum-bearing catalog with `curl -fsS https://weight-index-sandy.vercel.app/catalog.jsonl -o catalog.jsonl`. For setup with a coding agent, read [agent-setup.txt](https://weight-index-sandy.vercel.app/agent-setup.txt).

Inspect installers before running them. They check the selected release artifact against SHA256SUMS.txt. Trust in that file depends on the GitHub release account.

- macOS or Linux: `curl -fsSL https://weight-index-sandy.vercel.app/install.sh | sh`
- Windows: `Invoke-RestMethod https://weight-index-sandy.vercel.app/install.ps1 | Invoke-Expression`

## Local libraries

Quote the optional pattern so the shell leaves it intact. The CLI matches * and ? against full paths without regard to ASCII case. Omit the pattern to download the entire snapshot, which may include many quants. The default destination includes the repository name and a commit prefix.

Scan reads the public catalog and hashes matching-size weight files locally. It checks the default Hugging Face, LM Studio and Ollama libraries, including content-addressed blobs. Pass one or more directories to scan custom libraries. Only byte-identical indexed files match. The scanner never uploads local paths or hashes, changes your cache or registers a backup. Use verify on a complete dedicated snapshot to submit a proof.
