# Contributing to weight-index

Start with [the architecture](docs/ARCHITECTURE.md), [agent rules](AGENTS.md) and [security reporting](SECURITY.md). For a first patch, pick one small, reproducible issue. Explain the behavior you want, the trust boundary it touches and a test that fails before the fix.

The original weight-index code uses the [Apache License, Version 2.0](LICENSE). Submit only code you have the right to contribute under those terms. Preserve third-party notices and identify any third-party code in your PR. Model licenses and redistribution checks remain separate.

## Work locally

Use a feature branch and a disposable checkout. Review dependency and script changes before installing. Use Node 24.4+, pnpm 10.34.10 and stable Rust with Clippy and rustfmt. Run as a non-root user. The tests start temporary Postgres and loopback servers. No database credentials, upstream account, GPU or model downloads are required.

Keep Cargo on your PATH for `pnpm test`. The suite checks the CLI license with offline Cargo metadata and builds the CLI for integration tests. For a fully offline run, fetch the locked Rust dependencies ahead of time with `cargo fetch --locked`.

```sh
node packages/db/scripts/preflight.ts
pnpm install --frozen-lockfile --ignore-scripts
pnpm policy
pnpm typecheck
pnpm lint
pnpm test
pnpm --filter @weight-index/db exec playwright install chromium --only-shell
pnpm test:browser
pnpm rehearse
cargo fmt --check
cargo test --locked
cargo clippy --locked -- -D warnings
```

The browser command rebuilds Next.js. Run `pnpm rehearse` to repeat the production bundle and CLI checks with 100,000 synthetic challenge outcomes. CI runs this test on the browser build. On Linux, use the CI browser install step on a disposable runner if system libraries are missing. The profile test waits for a real poll. Report failures and untested platforms plainly.

## Keep the boundary small

- Search the entire repository for callers and stored values first. Update the documented contract, SQL, CLI and shared vectors together. Generate new migrations and keep existing history intact.
- Use synthetic files. Test bad input, unauthorized callers, replays and revocation with actual cryptography and migrated Postgres. Stub only external HTTP. Never skip tests, lower assertions, log credentials or publish raw diagnostic dumps.
- Keep weights, torrent files, peer addresses, personal data and private keys out of the repository and web app. Restrict discovery to the reviewed API projection. Seeding and reported capacity do not establish possession.
- Keep each PR focused. Include commands, outcomes, upgrade impact and remaining risks. Have a human inspect sensitive changes including dependencies, auth, consent, retrieval, migrations, workflows and the checks themselves.

## For maintainers

PRs run on disposable hosted runners through `pull_request` with read-only repository access, no persisted checkout credentials, no secrets and no deployment. Never run untrusted changes with privileged triggers or on a machine containing production credentials.

Require the `checks` job and independent review on the protected default branch before accepting external changes. Enable private vulnerability reporting. These are repository settings, separate from the workflow. Review the actual workflow and scripts at the proposed commit before approving a fork run. A PR can change its own checks.

`pnpm policy` checks the workflow shape, route adapters, forbidden artifacts, common source violations and the Drizzle journal and schema. CI sets `POLICY_BASE` to the base commit to compare existing migration files. Locally set it to a full commit hash to run the same comparison. Source checks are limited heuristics. Review indirect imports, new migration SQL, grants and data flows manually. The dependency-free preflight checks the workspace and install configuration before pnpm runs. It is also PR-controlled. Changes to a recognized boundary require a matching policy change and adversarial test.
