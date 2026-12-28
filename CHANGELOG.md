# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
with the pre-1.0 policy below. Entries are grouped as `Added`, `Changed`,
`Fixed` and `Security`.

There are no Git release tags in this repository at the time of writing.
Version numbers below come from the checked-in manifests. The historical core
baseline is `0.2.0`; `contracts/keylease-core/Cargo.toml` is bumped to `0.3.0`
in earlier `Unreleased` work; the source is now `0.5.0` for the service usage
counters and views described below. The TypeScript
packages and workspace remain at `0.1.0`.

## [Unreleased]

### Added

- `KEYLEASE_HOME` relocates the CLI session store: absolute paths are used
  as-is, relative paths resolve against the working directory, and a leading
  `~`/`~/` expands to the home directory on POSIX only (not on Windows or for
  `~user`). Unset or empty keeps `<working directory>/.keylease/sessions.json`.
  Directories are created on the first write; existing stores are not migrated
  or modified (#248).
- `Service` now tracks `calls_served` (calls committed through `use_call`,
  including clamped commits that add only the calls still available) and
  `revenue` (provider payouts from `settle` and `revoke`). Both counters use
  checked arithmetic and survive re-pricing; the stored `Service` layout change
  needs a migration or a fresh deploy (#266, #267).
- New `get_pending_admin()` view returns the nominated admin, or `None` when no
  handover is pending and after `accept_admin` clears the slot (#268).
- New `is_paused()` view returns the emergency pause flag without exposing the
  admin, token or gateway addresses; a missing config returns `NotInitialized`
  (#269).
- The CLI's `parseServiceState` reads the optional `calls_served` and `revenue`
  fields when present and keeps working with records from older deployments
  (#267).
- `keylease env` now backs up an existing target file to `<file>.bak` (mode
  `0600`) before it rewrites the file, including `--unset` rewrites; missing or
  unchanged files do not create a backup (#244).
- Tests for the pnpm advisory tracking script that converts high and critical
  audit results into the weekly GitHub tracking issue (#368).
- `KEYLEASE_ALLOWED_METHODS` (default `GET,POST,PUT,PATCH,DELETE`) restricts the HTTP
  methods the proxy forwards. Any other method gets `405 method_not_allowed` with
  an `Allow` header before the token is verified, so it never spends a lease call;
  `HEAD` follows `GET` and `OPTIONS` stays accepted (#202).
- `LeaseVerifier.stats()` now exposes a copy of `denialsByReason`, counting
  every denial keyed by `FailureReason` (#207).
- Denial logs from `@keylease/proxy` now emit at `warn` level and include the
  verified or safely parsed `leaseId` and `consumer` public key without ever
  logging the bearer token or `authorization` header (#217).
- `KEYLEASE_MAX_CONCURRENT_PER_LEASE` (default `0`, unlimited) caps concurrent
  in-flight requests per lease id, returning `429 concurrent_limit_exceeded`
  with `Retry-After: 1` without charging quota (#208).

- `SIGHUP` now reloads the proxy's `KEYLEASE_CORS_*` settings into the running
  server for the next request, without dropping in-flight requests; invalid
  values are logged and the previous policy is kept. The listener is detached
  on `close()` (#204).
- Exhaustive public-entrypoint assertions for all 19 typed contract errors and
  a CLI/Rust numeric mapping regression; documented minimal triggers and the
  difference between source 0.4.0 and the older public testnet WASM.
- Copy-paste testnet acquire/env/proxy/curl quickstart with hidden stdin seed
  input, private session files and expected output shapes; two-replica quota
  guidance and a browser OPTIONS troubleshooting procedure.

- `docs/contract-errors.md`: every contract error code 1–16 with its exact
  variant name, typical cause, fix and CLI message, and which errors the CLI
  checks locally. Linked from the README contract error section, the
  troubleshooting guide and `keylease help`.
- Release workflow: keyless cosign signature for a `SHA256SUMS` file covering
  the package tarballs, contract wasm and SBOMs (`SHA256SUMS.sig`,
  `SHA256SUMS.pem`), verified in the run before release. The proxy image
  signature is verified the same way. Release notes include the verification
  commands.
- Release workflow: manual runs (`workflow_dispatch`) with a `dry_run` input,
  on by default, that build, test, package and scan without attesting, signing,
  pushing or releasing, and print the computed release notes.
- CI builds `@keylease/cli` and `@keylease/proxy` in separate steps, so a build
  failure names its package.
- `docs/troubleshooting.md`: exact CLI codes, token codes, contract traps and
  proxy 401/403 denials with the command or configuration change that fixes
  them.
- `CONTRIBUTING.md`: an end-to-end first-contribution walkthrough from
  `git clone` through a reviewable PR, with the repository's label/point scheme
  and three real open good-first issues.
- This changelog, linked from the README and CONTRIBUTING.
- `keylease-core` entry point `extend_lease(lease_id, extra_calls,
  extra_duration)`: consumer-authorised top-up of an active, unexpired,
  unsettled lease. One dimension may be zero; both may not. The top-up uses the
  `create_lease` price formula with checked arithmetic, adds to escrow and
  `price_paid`, grows `calls_limit` / `expires_at`, and emits a dedicated
  `lease_extended` event.
- Contract and troubleshooting documentation for the new entry point. The CLI
  has no `extend` command yet; call the contract directly.
- `keylease env --export` writes `export KEY=value` assignments, and rewrites
  managed entries with an `export` prefix consistently; `--unset` removes both
  forms.
- `keylease config show [--json]` prints each resolved setting with the layer
  that supplied it (flag, environment, file or default) and never prints
  unrelated environment values.
- `keylease config init [--force]` writes a validated starter
  `.keyleaserc.json` containing only non-default keys and refuses to overwrite
  an existing file without `--force`.
- `keylease settle` and `keylease revoke` ask for confirmation on interactive
  terminals, showing the action, lease id and service; `--yes` skips the prompt
  for scripted runs.
- `deploy/kubernetes/`: sample ConfigMap, Deployment and Service for the proxy,
  with `/healthz` liveness, `/readyz` readiness, Secret/ConfigMap environment
  wiring, a Service that publishes unready addresses so a cold pod can warm
  `/readyz`, and a 30-second termination grace period above the 10-second drain
  timeout (#231).
- `docs/proxy-reference.md`: every proxy error code with its HTTP status,
  retryability and trigger conditions, example legacy and RFC 9457 bodies, and
  `Retry-After` guidance; `scripts/proxy-errors-doc.test.mjs` keeps the table in
  step with the implementation and golden fixtures (#227).
- `docs/runbook.md` §3.9: a post-outage quota reconciliation procedure with
  verified `keylease use-call` commands, duplicate-accounting guards, settlement
  timing and a post-settlement balance checklist (#232).
- `LeaseRateLimiter`: the per-lease token bucket extracted behind an injected
  clock, with deterministic burst, refill, partial-refill and idle-eviction
  tests instead of real sleeps (#226).

### Changed

- `pnpm lint` runs ESLint with `--max-warnings 0`, locally and in CI (#291).
- `contracts/keylease-core` is bumped from `0.2.0` to `0.3.0` because the new
  entry point and event are additive ABI changes. No release tag is created by
  this change.
- `docs/troubleshooting.md` now lists `extend_lease` among the raising entry
  points for contract codes 2, 3, 5, 6, 7, 9, 10, 11 and 13.
- `keylease help` links the contract error code reference instead of a README
  anchor that no longer exists.

### Fixed

- `@keylease/proxy` compiles again: the `SIGHUP` CORS reload used
  `setProxyCors` without importing it and reassigned a constant.
- `keylease help` lists `register-service`, `--price` and `--poll-interval`.
- The README event catalogue no longer lists a schema version on every payload or
  a `lease_extended` event; the contract source has neither.
- Fix the compiled session-store error constructor so first acquisition can
  create its private session file; exercise the built artifact in regression tests.
- Restore bounds, service-index helpers, pause/admin-event definitions and
  missing CLI/proxy wiring omitted by upstream merges. Preserve numeric error
  codes 1–16 and append InvalidService=17, SameAdminAndGateway=18 and Paused=19;
  bump the source contract from 0.3.0 to 0.4.0. Existing deployed WASM is not
  upgraded by this change.
- Keep complete contract explanations as source comments and concise summaries
  in the embedded ABI spec, reducing WASM metadata within the unchanged size budget.
- Separate the upstream fetch timeout (15 seconds) from the incoming request
  deadline (300 seconds), retain response streaming/decompression, and count
  streamed response bytes in access logs. Restore CORS configuration, command
  dispatch and the current session-array test fixtures.
- `keylease-core` compiles again: `main` referenced constants, error variants,
  the admin events and the service list helpers that were never defined. The
  missing error variants are appended as `InvalidService = 17`,
  `SameAdminAndGateway = 18` and `Paused = 19`, and `create_lease` now returns
  `Paused` while the contract is paused.
- `set_gateway` rejects the admin's address with `SameAdminAndGateway`, the
  same separation of roles `init` enforces (#280).
- `register_service` rejects a `price_per_call` above `MAX_PRICE_PER_CALL`
  (10^12 token units) with `InvalidPrice`, so an extra zero fails loudly and
  lease totals stay far inside `i128` (#275).
- `create_lease` rejects durations under `MIN_LEASE_DURATION` (60 seconds)
  with `InvalidDuration`, so a lease cannot expire before its first proxied
  request; `keylease acquire --duration` checks the same minimum (#276).

### Security

- `extend_lease` adds a second escrow transfer path to review: it must require
  the stored lease consumer's auth, refuse settled/inactive/expired leases,
  price only the added calls, and never double-pay on settlement. The pre-1.0,
  unaudited policy in [SECURITY.md](./SECURITY.md) remains in force.

## [0.2.0] - keylease-core

Historical baseline before this branch. No Git tag exists for it; the entries
below are derived from the prior manifest, the current source and the commit
history (starting with `9aad5c5 feat: make keylease-core an escrowed Soroban
contract in this repo`).

### Added

- The on-chain component was re-scoped from a link to an external registry
  contract into the in-repo Soroban crate `contracts/keylease-core`, built with
  `soroban-sdk` 29 for `wasm32v1-none`.
- Prepaid escrow: `create_lease` pulls `calls × price_per_call` of the configured
  SAC token from the consumer before a lease exists.
- On-chain quota: gateway-authenticated `use_call` commits served calls so a
  second proxy cannot mint free quota.
- Deterministic payouts: permissionless `settle` after expiry or exhaustion and
  consumer-authorised `revoke` release `price_paid` at most once.
- Typed errors (codes 1–15) and events (`init`, `gateway`, `admin_proposed`,
  `admin_changed`, `service_registered`, `lease_created`, `calls_committed`,
  `lease_revoked`, `lease_settled`).
- Views `get_lease`, `get_service`, `get_config`, `remaining_calls` and the
  `version` ABI view, which is readable before `init`.
- Two-step admin handover (`propose_admin` / `accept_admin`), `InvalidConsumer`
  rejection of the contract as a lease consumer, overflow checks in `quote`,
  and read-side TTL bumps for leases, services and config.

### Changed

- The core product logic moved from a TypeScript wrapper around an external
  registry contract into this repository's Rust contract. The CLI and proxy now
  follow the contract ABI: reads are simulated over Soroban RPC instead of
  reading raw storage, and writes are signed invocations.
- `calls_committed` keeps its `(calls_committed, consumer, lease_id)` topics but
  publishes `(calls_used, remaining)` so indexers do not need a second read.
- The TypeScript client uses `@stellar/stellar-sdk` 17.4.0 so protocol-29
  transaction metadata parses correctly; the CLI and proxy remain unpublished
  at version `0.1.0`.

### Fixed

- Leases, services and config kept alive when only read by the proxy's
  `get_lease` simulation.
- Concurrent `acquire` runs preserve every session through a locked, atomic
  `.keylease/sessions.json` writer.
- `--rpc` URLs are validated before a client is built; non-loopback `http:`
  endpoints are rejected.
- Quota commits requeue counts after a failed `use_call` instead of dropping
  them.

### Security

- Escrow invariant: payouts use `price_paid × calls_used / calls_limit` and can
  happen only once per lease.
- Authorisation paths for admin, provider, consumer and gateway are covered by
  contract tests, including negative cases with cleared auth.
- The software is **pre-1.0 and has not been independently audited**. It is for
  development and testnet evaluation only until an audit is announced and the
  [mainnet readiness checklist](./docs/mainnet-readiness.md) is signed off.

## Compatibility policy

- The repository as a whole is pre-1.0 and unaudited; see
  [SECURITY.md](./SECURITY.md). Do not infer stability from a `0.x` version.
- For the contract, SemVer applies to the ABI: **patch** for internal fixes with
  no interface change, **minor** for additive entry points, views, error
  variants or events, and **major** for removed/renamed entry points or changed
  argument/storage layouts. Bump `contracts/keylease-core/Cargo.toml` with every
  contract change; clients should refuse a major version they do not recognise.
- For the TypeScript packages, additive changes keep `0.1.0` until a release is
  cut; breaking changes must be called out in the PR and in `Unreleased`.
- Unreleased entries move to a version heading only when a release is actually
  cut and tagged. Do not invent release dates or tags.
