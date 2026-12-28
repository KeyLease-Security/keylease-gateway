# keylease-gateway

[![CI](https://github.com/KeyLease-Security/keylease-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/KeyLease-Security/keylease-gateway/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-20%20%7C%2022%20%7C%2024-brightgreen.svg)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-12-orange.svg)](https://pnpm.io)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6.svg)](https://www.typescriptlang.org/)
[![Soroban](https://img.shields.io/badge/Soroban-soroban--sdk%2030-8A2BE2.svg)](https://soroban.stellar.org)
[![Stellar Testnet](https://img.shields.io/badge/Stellar-Testnet-08B5E5.svg)](https://stellar.expert/explorer/testnet/contract/CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC)

<!-- Recording placeholder: replace with the hosted ~2-minute testnet demo. -->
[▶ Watch the end-to-end demo](./docs/media/demo.mp4)

KeyLease sells **prepaid, per-call API access on Stellar**. A provider registers a
priced service on the Soroban contract, a consumer prepays a lease with real
XLM, and an edge proxy admits requests only while that lease still has calls
left on chain.

Everything the system depends on is Soroban:

| Layer | What it does on Stellar |
| --- | --- |
| [`contracts/keylease-core`](./contracts/keylease-core) | Soroban registry: services, prepaid leases, **escrow**, on-chain quota, provider payout + consumer refund |
| [`@keylease/cli`](./packages/cli) | Signs `create_lease` (paying the SAC token) and mints ed25519 session tokens; `settle`/`revoke`/`release` release escrow |
| [`@keylease/proxy`](./packages/proxy) | Verifies session tokens offline, reads lease state by **simulating** `get_lease`, streams responses, and commits served calls with `use_call` |

```
contracts/keylease-core  →  Soroban contract (Rust, soroban-sdk 30)
packages/cli             →  @keylease/cli     acquire / env / status / sessions / settle / revoke
packages/proxy           →  @keylease/proxy   lease-verifying reverse proxy
```

**Deployed on Stellar Testnet:**
[`CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC`](https://stellar.expert/explorer/testnet/contract/CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC)
(see [Deployments](#deployments)).

Migrating an existing API from static API keys? See **[docs/migration.md](./docs/migration.md)**
for provider and consumer checklists, token/lease comparison, and revocation cache timing.

---

## Architecture

```
 ┌──────────┐
 │ Client   │  1. keylease acquire --service weather-api --calls 100
 │ (dev /   │
 │  CI job) │
 └────┬─────┘
      │  2. create_lease(consumer, service, calls, duration)   ┌──────────────────────────────┐
      ├───────────────────────────────────────────────────────▶│        keylease-core         │
      │      consumer signs; contract pulls escrow:            │  (Soroban, Rust, this repo)  │
      │      calls × price_per_call  (SAC token)               │                              │
      │                                                        │  services · leases · escrow  │
      │  3. u64 lease id ◀─────────────────────────────────────│  use_call · settle · revoke  │
      │                                                        └──────────────┬───────────────┘
      │  4. keylease acquire mints                             ▲              │
      │     kls1.<payload>.<ed25519 sig>                       │              │
      ▼                                                        │ 6. get_lease │ 8. use_call
 ┌──────────────────────────────┐                              │  (simulate)  │  (gateway
 │  5. GET /v1/weather          │                              │              │   commits)
 │     Authorization: Bearer …  │                              │              │
 └──────────────┬───────────────┘                              │              │
                ▼                                              │              │
 ┌─────────────────────────────────────────────┐               │              │
 │            @keylease/proxy                  │───────────────┘              │
 │  7. verify token signature + expiry offline │                              │
 │  9. check active / expiry / quota on chain  │──────────────────────────────┘
 │ 10. local counter + batched quota commits   │
 │ 11. forward only allowed requests           │
 └──────────────────┬──────────────────────────┘
                    ▼
           ┌─────────────────┐
           │  Upstream API   │   ← never sees an unverified request
           └─────────────────┘
```

The sequence of these steps, the trust boundaries between client, proxy,
RPC, contract and SAC token, and the attacker model are documented in
**[docs/architecture.md](./docs/architecture.md)**.

For proxy operator details on verification caching (cached outcomes/TTLs,
single-flight/error behavior, and revocation staleness window), see
**[Proxy verification cache and revocation latency](./docs/architecture.md#proxy-verification-cache-and-revocation-latency)**.

### Why it is shaped this way

- **Access is prepaid on chain.** `create_lease` is not a registry write: it
  transfers `calls × price_per_call` of the configured SAC token from the
  consumer into the contract's escrow. A lease therefore cannot exist without
  the consumer having paid for it, and the provider cannot be paid twice.
- **Settlement is deterministic.** `settle` (permissionless after expiry or
  quota exhaustion) pays `provider = price_paid × calls_used / calls_limit` and
  refunds the remainder to the consumer. `revoke` does the same for the unused
  calls immediately, with the consumer's authorisation.
- **Quota is enforced on chain, not just in memory.** A proxy's local counter
  is only a fast path; running a second proxy would otherwise mint free quota.
  The gateway account commits served calls with `use_call`, so `calls_used` on
  chain reflects real traffic and every instance sees the same remaining quota.
- **The signature check is offline.** A bearer token is
  `kls1.<base64url(payload)>.<ed25519 signature>` where the payload carries
  `(v, lease_id, consumer, iat, exp)` plus an optional `service` claim, and
  the signature is produced by the consumer's Stellar key. Forged or expired
  tokens never reach the RPC layer (see [Session token payload](#session-token-payload)).
- **Reads go through simulation.** Lease state is read by simulating
  `get_lease` over Soroban RPC rather than poking at raw contract storage, so
  the proxy follows the contract's ABI instead of its storage layout, and
  contract errors (`Error(Contract, #5)`) map to precise HTTP decisions.
- **Long-lived entries are bumped.** Leases and services are persistent
  entries whose TTL is extended on every write **and** every read, so a lease
  does not disappear from state while it is still payable, even if it is only
  ever read (the proxy's `get_lease` path).

---

## Quota batching and on-chain reconciliation

The proxy has two quota views:

- **Locally observed usage** is maintained in memory by `LeaseVerifier`. Each
  served, accepted request increments that process's counter immediately.
- **On-chain committed usage** is maintained by the Soroban contract as
  `calls_used`. A configured gateway key is required for batched `use_call`
  commits.

The local counter is the fast path: it admits traffic without waiting for an
RPC round trip. It is not durable and is not a substitute for the lease's
on-chain state.

When a gateway secret is configured, the proxy queues one count per lease.
The queue flushes when the **total pending count across leases reaches 50**,
after a **10-second interval**, when the tracked-lease bound triggers an early
flush, or during shutdown's `close()` drain. Operators can override the batch
size and interval with `KEYLEASE_QUOTA_BATCH` and `KEYLEASE_QUOTA_FLUSH_MS`.
Each flush snapshots pending counts and issues a separate `use_call(lease_id,
count)` for each lease. Commits are serialized and are fire-and-forget from
the client request path: the request has already been admitted and returned
without waiting for commit success.

If an RPC commit fails, that lease's count is returned to the pending map and
`onError` logs it. The implementation schedules jittered exponential retry
backoff (1-second base, 30-second cap by default) and makes at most five total
commit attempts per pending batch. Later local traffic is added to requeued
pending usage, so a later successful commit can include both earlier and newly
observed calls. Repeated failure does not turn local usage into an HTTP 5xx,
and the on-chain lease remains authoritative for settlement.

There is an explicit crash window: the verifier counter and quota batch map
live only in process memory. Calls observed since the last successful commit
can be lost if the process exits unexpectedly or restarts; pending usage is
not guaranteed to survive. Graceful close attempts to flush remaining counts,
but a forced process termination or unavailable RPC may leave committed usage
behind. The new process starts with an empty local counter and reads the
lease's last committed on-chain state, so a restart may temporarily permit
usage that is not yet reflected in a newly started or rebuilt counter.

Multiple proxy instances do not share a local counter or in-process retry
queue. Each instance admits from `max(on-chain calls_used, local_calls)` and
its own counter only. They can therefore have independent over-admission
windows and may batch separate `use_call` calls for the same lease. The contract
receives and applies gateway-authorized commits; concurrent instances are
not assigned disjoint call ranges. Operators should use the on-chain
`calls_used` value and reconciliation procedures as the source of truth.

An operator can reconcile usage with `use_call`. This is typically done with
the gateway account configured for the proxy and the count representing usage
known to be missing from `calls_used`. Before invoking it, obtain the observed
request usage and check the lease's on-chain state; avoid resubmitting a batch
that may already have committed. An already-observed call that was later
committed by one or more proxies must not be counted twice. The contract's
settlement calculation uses on-chain `calls_used`, while local counters affect
only each proxy process's admission decisions until their commits succeed.

```mermaid
sequenceDiagram
    participant C as Client/request path
    participant V as Proxy local quota counter
    participant B as Batch/flush mechanism
    participant RPC as Stellar RPC / keylease-core

    C->>V: Accepted verified request
    V->>V: Increment local lease count
    V->>B: Record lease call
    alt total pending reaches batch size or interval expires
        B->>B: Snapshot pending counts
        B->>RPC: use_call(lease_id, count)
        alt commit succeeds
            RPC-->>B: Success
            B->>B: Clear retried batch
        else RPC commit fails
            RPC-->>B: Error
            B->>B: Requeue count and schedule bounded jittered retry
        end
    else shutdown
        B->>RPC: Close: flush remaining counts
    end
```

---

## Quickstart

<!-- Generated from scripts/demo/quickstart.sh; placeholder until the GIF is recorded. -->
![Animated KeyLease quickstart](./docs/media/quickstart.gif)

Use Bash, Node ≥20.11 and the repository's pinned pnpm. Start in the repository
root with a **funded testnet consumer account**; get test XLM from
[Friendbot API documentation](https://github.com/stellar/friendbot#api-usage). The address below comes from
[`deployments.json`](./deployments.json). Never paste a real seed into this
README, a terminal recording, or a command argument. `read -s` hides the prompt
and `--secret -` reads the seed from stdin. Leave shell tracing (`set -x`) off.

```bash
pnpm install --frozen-lockfile
pnpm build
repo_root="$PWD"
export KEYLEASE_NETWORK=testnet
export KEYLEASE_RPC_URL=https://soroban-testnet.stellar.org
export KEYLEASE_CONTRACT_ID=CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC

# Secret placeholder: <FUNDED_TESTNET_CONSUMER_SECRET>; enter it at the prompt.
read -rsp 'Funded testnet consumer seed: ' consumer_seed; printf '\n'
demo_dir=$(mktemp -d)
chmod 700 "$demo_dir"
# Keep the bearer token out of stdout; session/env files stay in this private dir.
(cd "$demo_dir" && printf '%s\n' "$consumer_seed" | \
  node "$repo_root/packages/cli/dist/index.js" acquire \
    --service weather-api --calls 25 --duration 3600 --secret - --quiet)
unset consumer_seed
(cd "$demo_dir" && node "$repo_root/packages/cli/dist/index.js" env \
  --service weather-api --file "$demo_dir/session.env")
# Expected: Wrote 7 keys to <temporary directory>/session.env
set -a
source "$demo_dir/session.env"
set +a
node packages/cli/dist/index.js status --lease "$KEYLEASE_LEASE_ID"
# Expected shape (ids, amounts and dates vary):
# Lease <id>
#   network    : testnet
#   service    : weather-api
#   calls      : 0/25
#   remaining  : 25

# A local protected API makes the example reproducible without a third party.
node scripts/demo/upstream.mjs 8081 &
upstream_pid=$!
# This one-request, one-process demo intentionally uses local quota only.
# Production needs the registered gateway seed from your secret manager:
# KEYLEASE_GATEWAY_SECRET=<REGISTERED_TESTNET_GATEWAY_SECRET>
unset KEYLEASE_GATEWAY_SECRET
export KEYLEASE_UPSTREAM_URL=http://127.0.0.1:8081
export HOST=127.0.0.1 PORT=8080
node packages/proxy/dist/index.js > "$demo_dir/proxy.log" 2>&1 &
proxy_pid=$!
for attempt in {1..30}; do
  if curl --fail --silent http://127.0.0.1:8080/healthz >/dev/null; then break; fi
  sleep 1
done
curl --fail-with-body --include \
  -H "Authorization: Bearer $KEYLEASE_SESSION_TOKEN" \
  http://127.0.0.1:8080/v1/weather
# Expected: HTTP/1.1 200 OK
# x-keylease-lease-id: <your new lease id>
# x-keylease-calls-remaining: 24
# {"demo":"weather-api","path":"/v1/weather"}

kill "$proxy_pid" "$upstream_pid"
unset KEYLEASE_SESSION_TOKEN
# The prepaid lease remains on testnet; after expiry use settle, or revoke it
# with the consumer's signer. Remove the private local demo files when done:
rm -rf -- "$demo_dir"
```

This demo does not commit served calls on chain. Do not use its local-only
configuration for production, restarts, or multiple replicas. For a registered
gateway, inject `KEYLEASE_GATEWAY_SECRET` from the secret manager and follow
[quota reconciliation](#quota-batching-and-on-chain-reconciliation) and the
[two-replica guide](./docs/runbook.md#two-proxy-replicas-and-global-quota).
The checked-in source and the existing testnet deployment have different ABI
versions; see [error compatibility](./docs/contract-error-coverage.md#deployment-compatibility).

### Run the proxy container

Published proxy images are available from GHCR for `v*` releases. This uses the
same local-only quota mode unless the registered gateway secret is injected:

```bash
docker run --rm -p 8080:8080 \
  -e KEYLEASE_UPSTREAM_URL=https://api.example.com \
  -e KEYLEASE_CONTRACT_ID=CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC \
  -e KEYLEASE_NETWORK=testnet \
  ghcr.io/keylease-security/keylease-gateway/proxy:v0.1.0
```

The container listens on port `8080`; `GET /healthz` is its liveness check.
The container listens on port `8080` and exposes `GET /healthz` for
readiness checks. Set `KEYLEASE_GATEWAY_SECRET` only on instances that should
commit batched `use_call` quota updates on chain.

A Kubernetes Deployment and Service example, including the Secret keys it
expects, is in [`deploy/kubernetes/`](./deploy/kubernetes/README.md).

The proxy serves plain HTTP. To expose it publicly, terminate TLS in nginx and
set `KEYLEASE_TRUST_PROXY` to nginx's address only. The runbook has a complete
server block, the headers to set and clear, and how to verify that
`X-Forwarded-For` cannot be spoofed: [Running behind nginx](docs/runbook.md#6-running-behind-nginx).

# 5. call through it
curl -H "Authorization: Bearer $KEYLEASE_SESSION_TOKEN" http://localhost:8080/v1/weather
#   < x-keylease-lease-id: 2
#   < x-keylease-calls-remaining: 24

# 6. settle the lease after it expires (pays provider, refunds the rest)
node packages/cli/dist/index.js settle --lease 2 --secret "$STELLAR_SECRET"
```

### Record the demo

The local demo script acquires a five-call **testnet** lease, writes its session
keys to a private temporary `.env`, starts a local mock upstream and proxy, then
shows one allowed request and one rejected forged token. It prompts for the
funded testnet secret without echoing it, suppresses the CLI's token output, and
never needs or displays a mainnet key. The prepaid testnet lease remains on
chain after the local processes stop.

For the animated quickstart, install `asciinema` and
[`agg`](https://github.com/asciinema/agg), then record without enabling stdin
capture:

```bash
mkdir -p docs/media
asciinema rec docs/media/quickstart.cast
# In the recorded shell:
bash scripts/demo/quickstart.sh
# Exit the recorded shell, then render the GIF:
agg docs/media/quickstart.cast docs/media/quickstart.gif
```

For the video, record `bash scripts/demo/quickstart.sh` in OBS while narrating
the flow, save it as `docs/media/demo.mp4`, and replace the placeholder link
above with the hosted video URL before publishing. Suggested caption / pinned
comment commands:

```text
keylease acquire --network testnet --contract <testnet-contract-id> --service weather-api --calls 5 --duration 3600 --secret [hidden]
keylease env --service weather-api --file .env
KEYLEASE_UPSTREAM_URL=http://localhost:<local-upstream-port> node packages/proxy/dist/index.js
curl -i -H "Authorization: Bearer [session token]" http://localhost:<proxy-port>/v1/weather
curl -i -H "Authorization: Bearer kls1.forged.invalid" http://localhost:<proxy-port>/v1/weather
```

Offline sanity check of a token (no RPC required):

```bash
node packages/cli/dist/index.js status --token "$KEYLEASE_SESSION_TOKEN"
```

Redeploying the contract from source (needs Rust + `stellar-cli` ≥ 25.2):

```bash
pnpm contract:test          # cargo test against a real SAC instance
pnpm contract:build         # wasm32v1-none artifact
pnpm deploy:testnet         # upload → create → init → register → demo lease
```

The deploy script funds fresh admin/gateway/provider/consumer accounts through
friendbot, writes `deployments.json` (public) and
`.keylease/testnet-accounts.json` (git-ignored secret seeds).

---

## Proxy benchmarks

Run the deterministic verifier, quota and header benchmarks with:

```bash
pnpm --filter @keylease/proxy bench
node scripts/benchmark-report.mjs \
  packages/proxy/benchmark-results.json \
  packages/proxy/benchmark-baseline.json
```

The suite uses fixed in-process lease state and a fixed signing key; it makes
no network or RPC calls. Results are reported in operations per second.
A negative percentage in the baseline column means slower throughput. Recalibrate
`benchmark-baseline.json` only when an intentional performance change is accepted.

## CLI reference

CLI invocations return the following process exit codes:

| Exit code | Condition |
| --- | --- |
| `0` | Command completed successfully |
| `1` | Command or runtime failure, including RPC failures, transaction failures, denials, and token verification failures |
| `2` | Usage/configuration error, including unknown commands, missing or invalid options, and invalid `.keyleaserc.json` |
| `130` | Execution interrupted by SIGINT (Ctrl+C) |

The usage section in [CLI reference](#cli-reference) and `keylease help` list the
supported commands and options. `--json` errors are written to stderr so stdout
remains parseable; success JSON is written to stdout.

| Command | Purpose |
| --- | --- |
| `keylease acquire --service <id> --calls <n> --duration <secs> --secret <key>` | Invokes `create_lease` (paying the SAC token into escrow) and prints a signed session bearer token; `--duration` is 60 seconds to 365 days |
| `keylease acquire --service <id> --calls <n> --duration <secs> --dry-run` | Quotes the price of those calls without signing, creating a lease or storing a session; `--duration` is 60 seconds to 365 days |
| `keylease acquire --service <id> --calls <n> --duration <secs> --secret <key>` | Invokes `create_lease` (paying the SAC token into escrow) and prints a signed session bearer token |
| `keylease env --service <id> [--file .env] [--lease <id>] [--export]` | Writes the temporary keys of an acquired lease into a local `.env`. Selects newest unexpired lease by default, or explicit lease via `--lease <id>` |
| `keylease env --service <id> --export [--file .env]` | Writes `export KEY=value` assignments so the file can be sourced directly |
| `keylease acquire --service <id> --calls <n> --duration <secs> --dry-run` | Quotes the price of those calls without signing, creating a lease or storing a session |
| `keylease env --service <id> [--file .env] [--export]` | Writes the temporary keys of an acquired lease into a local `.env` |
| `keylease env --unset [--file .env]` | Removes the KeyLease session keys (`KEYLEASE_SESSION_TOKEN`, `KEYLEASE_LEASE_ID`, `KEYLEASE_SERVICE`, …) from the `.env`, keeping every other line |
| `keylease status --lease <id>` | Reads live lease state by simulating `get_lease` |
| `keylease status --token <token>` | Verifies a session token offline |
| `keylease status --token <token> --check-chain [--json]` | Also checks the referenced lease's on-chain active state, consumer, and remaining quota |
| `keylease status --all [--json]` | Looks up every stored unexpired lease (deduplicated, 4 lookups at a time) and prints calls used against limits; expired, settled/revoked, missing or failing leases are shown as unavailable without failing the command |
| `keylease decode-token <token> [--json]` | Prints a session token's payload claims offline without verifying the signature; output is labelled unverified and never includes the signature or raw token |
| `keylease sessions [--json]` | Lists locally stored leases with cost, expiry, and status; `--json` uses the versioned `{ schemaVersion: 1, sessions: [...] }` envelope |
| `keylease sessions --prune [--json]` | Removes locally stored leases that have expired |
| `keylease doctor [--network <name>] [--rpc <url>] [--contract <id>] [--json]` | Checks config resolution and session-store health offline; when a network setting is explicitly configured, also checks Soroban RPC reachability and contract existence. Exits 1 if any check fails |
| `keylease settle --lease <id>[,<id>...] [--lease <id> ...] --secret <key>` | Settles multiple expired/exhausted leases |
| `keylease revoke --lease <id>[,<id>...] [--lease <id> ...] --secret <key>` | Revokes multiple leases and refunds unused calls |
| `keylease help` · `keylease --version` | Help / version |

Common flags: `--network testnet|mainnet|local`, `--rpc <url>`,
`--contract <id>`, `--json` (machine-readable output). Transaction commands
`acquire`, `settle`, and `revoke` also accept `--fee <stroops>` (positive
integer; defaults to the Stellar SDK base fee) and `--timeout <seconds>`
(positive integer; defaults to 60 seconds).

`settle` and `revoke` accept repeated `--lease` flags or comma-separated IDs.
IDs are de-duplicated and each lease gets an outcome in the summary table; with
`--json`, the command prints an array of per-lease results. An already-settled
lease is reported as `already_settled` and does not stop the batch. Both
commands continue through all IDs and return exit code 1 if any lease has a
real failure, or 0 if all leases succeeded or were already settled.

Because both commands move escrow irreversibly, they ask for confirmation when
stdin and stdout are both TTYs and `--yes` is absent. The prompt shows the
requested action, lease id and service. Declining skips that lease without
submitting a transaction and reports it as `cancelled`. Scripted and non-TTY
runs proceed without a prompt; pass `--yes` to make that explicit.
| `keylease completions <shell>` | Prints a bash, zsh or fish completion script (`bash`, `zsh`, `fish`) |
| `keylease settle --lease <id> --secret <key> [--yes]` | Settles an expired/exhausted lease: provider payout + consumer refund |
| `keylease revoke --lease <id> --secret <key> [--yes]` | Ends a lease early and refunds its unused calls |
| `keylease config show [--json]` | Prints each resolved setting (`network`, `rpc`, `contract`, `service`) and the layer that supplied it |
| `keylease config init [--force]` | Writes a starter `.keyleaserc.json` containing only non-default keys; refuses to overwrite without `--force` |
| `keylease use-call --lease <id> --count <n> --secret <gateway-key>` | Commits served calls on chain as the registered gateway. **Spends quota without serving a call** — use only to reconcile after a proxy outage |
| `keylease whoami [--secret <key>] [--json]` | Prints the resolved network, RPC URL, contract id, consumer public key and locally stored leases |
| `keylease help` · `keylease --version` | Help / version |

Common flags: `--network testnet|mainnet|local`, `--rpc <url>`,
`--contract <id>`, `--json` (machine-readable output), `--dry-run`
(`acquire` only).

`--verbose` (global, accepted before or after the command) prints `debug:`
lines to **stderr**: the resolved network, RPC URL origin and contract, each
RPC method with its duration, and every transaction-polling attempt. stdout is
unchanged, so `--json` output stays parseable. Secret seeds are never logged,
session tokens are redacted, and RPC URLs are reduced to their origin so API
keys in the path or query string are not printed.

#### Diagnostics with `keylease doctor`

`keylease doctor` prints one `PASS`/`FAIL` line per check and exits `1` if any
check fails. Offline checks (`config` resolution and session-store health)
always run. Network checks (`rpc` reachability and `contract` existence) are
added only when a network setting is explicitly configured through a flag,
`KEYLEASE_*` environment variable, or `.keyleaserc.json`.

With `--json`, the command writes `{ "checks": [{ "name": "config", "ok": true,
"detail": "…" }] }` to stdout and still uses exit code `1` on a failed check.

#### Error responses with `--json`

When `--json` is set, errors are emitted to stderr as machine-readable JSON
instead of plain text. The format is stable across all commands:

```json
{
  "error": {
    "code": "missing_option",
    "message": "--duration is required",
    "hint": "run \"keylease help\" for usage"
  }
}
```

The `error` object always contains:
- `code` (string): A stable machine-readable error identifier
- `message` (string): Human-readable error description
- `hint` (string, optional): Actionable suggestion (hints are omitted for token and runtime errors)

**Error codes** are drawn from three categories:

**CLI validation errors** (exit code 2):
- `parse_error` — Invalid argument syntax or unknown flag
- `missing_option` — Required flag not provided
- `invalid_option` — Flag value failed validation (not a number, not a Stellar key, etc.)
- `unexpected_argument` — Positional argument where none expected
- `unknown_command` — Unrecognized command name
- `usage_error` — Generic validation issue

**Token verification errors** (exit code 1):
- `malformed_token` — Token format invalid (wrong prefix, not base64url, missing fields)
- `unsupported_version` — Token version mismatch
- `invalid_consumer` — Consumer public key invalid
- `bad_signature` — Ed25519 signature does not verify
- `consumer_mismatch` — Token consumer doesn't match expected
- `lease_mismatch` — Token lease_id doesn't match requested
- `token_expired` — Token past expiry time
- `token_not_yet_valid` — Token's issued-at time hasn't arrived (clock skew)

**Runtime errors** (exit code 1):
- `internal_error` — Unhandled exceptions, RPC failures, etc.

Success output remains unchanged: `--json` renders structured data to stdout
without wrapping.

`status --token` checks the token signature and expiry offline. Add
`--check-chain` to also simulate `get_lease` and check that the lease is active,
belongs to the token's consumer, and has calls remaining. The result includes
the on-chain service; call limits are not claims encoded in the session token.
Chain lookup failures are reported as failed checks and return exit code 1.

#### Session token payload

`keylease acquire` prints a `kls1.<base64url(payload JSON)>.<base64url(ed25519 signature)>`
bearer token signed by the consumer key. The payload is:

| Claim | Type | Meaning |
| --- | --- | --- |
| `v` | number | Token format version, `1` |
| `lease_id` | string | On-chain lease id |
| `consumer` | string | Stellar public key (`G...`) that owns the lease and signed the token |
| `iat` · `exp` | number | Issued-at / expiry, unix seconds |
| `service` | string, optional | Service id passed to `acquire --service`, i.e. the service the lease was bought for |

`service` is an **additive, optional v1 claim**: the version stays `1`, and a
token without it (anything minted before service binding) is still a valid v1
token. Verification with `verifySessionToken(token, { expectedService })`
(exported from `@keylease/cli/token`) follows one rule:

- token carries `service` and it differs from `expectedService` → rejected with
  the `service_mismatch` token error code;
- token carries a matching `service` → accepted;
- legacy token without `service` → accepted (the on-chain lease is still the
  authority on which service it pays for, as before);
- no `expectedService` given → the claim is not checked.

The claim is covered by the signature, so it cannot be edited without failing
with `bad_signature`. A `service` that is present but not a non-empty string is
`malformed_token`. Verifiers that predate the claim ignore it, so new tokens
keep working with them.

`keylease status --lease 42` reads the on-chain lease state and reports the network and contract address:

```text
Lease 42
  network    : testnet
  contract   : CC2YHTV3...UOXDA3KRC
  service    : weather-api
  provider   : GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
  consumer   : GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX
  calls      : 4/10
  escrow     : 10000 (paid into keylease-core)
  expires at : 2023-11-15T10:00:00.000Z
  active     : yes
  settled    : no
```

Add `--json` for machine-readable output, including the full contract id:

```json
{
  "leaseId": "42",
  "network": "testnet",
  "contract_id": "CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC",
  "service": "weather-api",
  ...
}
```

`--secret` is the consumer account's **Stellar secret seed**. It signs the
`create_lease` transaction and the session token, and it never leaves the
process — it is not printed, logged, or written to disk.

Session bearer tokens (`kls1.*` format) are redacted in all error messages and
logs. If a token parse error or verification failure occurs, the CLI will
display `kls1.<redacted>` instead of the full token value, ensuring credentials
are never leaked to terminal output, CI logs, or pasted issues.

`acquire --dry-run` calls `quote` on `keylease-core` first and prints the
service, call count, duration, quoted price (token smallest units) and the
expiry the lease would get — then stops. Nothing is signed, no lease is created
and nothing is written to `.keylease/sessions.json`, so a typo in `--calls`
costs no testnet XLM. `--secret` is optional with `--dry-run`; pass it to see
the consumer address the lease would use. Add `--json` for machine-readable
output (`dry_run: true`, `price`, `expires_at`).

`acquire` remembers the lease in `.keylease/sessions.json` (git-ignored) so
`env` can find it later. The store maintains multiple leases per service to
support parallel acquisitions and renewals. `env` selects the newest unexpired
lease automatically, or use `--lease <id>` to pick a specific one. `env` then
merges these keys, replacing existing ones and preserving everything else in the file:
`env` can find it later. The store is a local cache with best-effort locking:
writes are serialized within a process, guarded across processes by an
exclusive `.keylease/sessions.json.lock` (2 s wait; a lock older than 10 s is
treated as abandoned and removed once), and land via an atomic temp-file
rename, so parallel `acquire` runs for different services keep every session.
If the lock stays held, the command fails with a `locked` error naming the
lock file. `env` merges these keys, replacing existing ones and
preserving everything else in the file:

```dotenv
KEYLEASE_SERVICE=weather-api
KEYLEASE_LEASE_ID=42
KEYLEASE_CONSUMER=GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX
KEYLEASE_SESSION_TOKEN=kls1.eyJ...signature
KEYLEASE_CALLS_LIMIT=25
KEYLEASE_ISSUED_AT=1700000000
KEYLEASE_EXPIRES_AT=1700003600
```

The file is meant to be sourced, so values are shell-quoted: plain values made
of `A-Z a-z 0-9 _ . : @ / -` are written bare, and anything else is
double-quoted with `\`, `"` and `$` escaped. A service id containing a space or
`#` therefore reads back intact:

```dotenv
KEYLEASE_SERVICE="weather api #1"
KEYLEASE_SESSION_TOKEN="kls1.a\$b.c\"d"
```

```bash
set -a; . ./.env; set +a
# KEYLEASE_SERVICE is now exactly `weather api #1`
```

Each stored session also records `pricePaid` and `pricePerCall`, in the token's
smallest units. Acquisition quotes before creating the lease and checks the
resulting on-chain escrow; if the price changed between those steps, the session
records the on-chain amount and acquisition warns about the mismatch. Existing
session files without these optional fields remain valid.

`keylease sessions` lists the stored service, lease ID, calls limit, remaining
calls when known, cost, expiry, and whether the lease is active or expired. Add
`--json` for machine-readable output, `--prune` to remove expired entries, or
`--remove <id>` to forget a specific lease before it expires (for example, after
a compromise or a cancellation). `--remove` searches every service in the store,
accepts repeated or comma-separated IDs, writes through the locked store path,
and reports which IDs were removed and which were not found. `--prune` cannot be
combined with `--remove`. `status --lease` shows the on-chain escrow total and
cost per call. If the session store is missing, acquire a lease first; if it is
corrupt, back it up or repair it before retrying.

#### `keylease sessions --json` schema (version 1)

`keylease sessions --json` prints one object with a versioned envelope:

```json
{
  "schemaVersion": 1,
  "sessions": [
    {
      "service": "weather-api",
      "lease_id": "42",
      "calls_limit": 10,
      "remaining_calls": 7,
      "price_paid": 10000,
      "price_per_call": 1000,
      "expires_at": 1700003600,
      "status": "active"
    }
  ]
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `schemaVersion` | number | Envelope version. Always `1` for this shape; it changes only for breaking changes |
| `sessions` | array | Stored leases, sorted by `expires_at` ascending, then by `lease_id` (numerically for canonical decimal ids, otherwise as text), then by `service` |
| `sessions[].service` | string | Service id the lease was acquired for |
| `sessions[].lease_id` | string | On-chain lease id |
| `sessions[].calls_limit` | number | Number of calls the lease prepaid |
| `sessions[].remaining_calls` | number, optional | Calls left on the lease. Present only when the stored session records calls used; omitted otherwise |
| `sessions[].price_paid` | number, optional | Total escrowed amount in token smallest units. Present when the session recorded it |
| `sessions[].price_per_call` | number, optional | Price per call in token smallest units. Present when the session recorded it |
| `sessions[].expires_at` | number | Lease expiry as unix seconds |
| `sessions[].status` | string | `active` when `expires_at` is in the future for the local clock, otherwise `expired` |

`keylease sessions --remove <id> --json` prints a different shape:

```json
{
  "removed": [{ "service": "weather-api", "lease_id": "42" }],
  "not_found": ["999"]
}
```

`removed` lists every removed lease with its service; `not_found` lists the
requested ids that no service stored. The command exits `0` when it can read the
store, even if no id matched. A missing or corrupt store still exits `1`.

#### Service registry and provider controls

`keylease services` calls `list_services(start, limit)` and then `get_service`
for each returned id, so the table shows each service id, active flag and price
per call. `keylease services list` is accepted as an alias. `--start` is a
zero-based offset (default `0`) and `--limit` is 1 to 50 (default `50`). An empty
page prints `(no services registered)` and exits `0`. With `--json` the output is
`{ "start": n, "limit": n, "services": [{ "service", "provider", "active", "price_per_call", "lease_count" }] }`.

`keylease set-service-active --service <id> --active true|false --secret <key>`
calls `set_service_active` to pause (`false`) or resume (`true`) a service. The
`--secret` must belong to the provider that registered the service. `--active`
accepts only the strict values `true` and `false`. If another account signs, the
command exits `1` with `error.code = "auth_failure"` and a message that names the
service and asks for the provider account. An unregistered service exits `1`
with `error.code = "service_not_found"`. With `--json` a success prints
`{ "service", "provider", "active", "price_per_call", "lease_count" }`.

#### Environment file merge rule

When `keylease env` writes to a `.env` file, it merges the new session keys with
existing content according to these rules:

- Matching keys are replaced in place, preserving their relative line order and
  any `export` prefix from the original assignment
- With `--export`, every managed assignment is rewritten with an `export`
  prefix, including keys that were previously bare; unrelated lines keep their
  own prefix
- Duplicate assignments of the same key (whether prefixed with `export` or not)
  are deduplicated — only the first occurrence is kept, updated with the new
  value; subsequent duplicates are dropped
- Non-matching lines and comments are preserved as-is
- New keys that don't already exist are appended at the end
- The file always ends with a single newline

Example: starting with this `.env`:

```bash
export KEYLEASE_SESSION_TOKEN=old_value
OTHER_VAR=keep_me
KEYLEASE_SESSION_TOKEN=duplicate  # This line will be dropped
# My comment
```

Running `keylease env --service my-api` with a new token produces:

```bash
export KEYLEASE_SESSION_TOKEN=new_value
OTHER_VAR=keep_me
# My comment
KEYLEASE_SERVICE=my-api
KEYLEASE_LEASE_ID=...
```

This ensures that stale or duplicate exported tokens cannot accidentally shadow
the active lease credentials in shells that process both lines.

Before `keylease env` rewrites an existing file, it copies the previous contents
to `<file>.bak` (for example `.env.bak`) and restricts the copy to `0600` too.
A missing target file and an unchanged file do not create a backup. The
`--unset` rewrite follows the same rule, and each rewrite replaces the previous
backup. The backup path is printed in the human output and included as `backup`
when the field is available in `--json` output.

To clean up after a lease expires, run `keylease env --unset [--file .env]`. It
removes every key `keylease env` writes (`KEYLEASE_SERVICE`, `KEYLEASE_LEASE_ID`,
`KEYLEASE_CONSUMER`, `KEYLEASE_SESSION_TOKEN`, `KEYLEASE_CALLS_LIMIT`,
`KEYLEASE_ISSUED_AT`, `KEYLEASE_EXPIRES_AT`), with or without an `export`
prefix, and leaves comments, blank lines and other variables (including
configuration such as `KEYLEASE_NETWORK`) untouched. A missing file is not an
error and is not created.

#### Session store format

The `.keylease/sessions.json` file stores acquired leases keyed by service id.
Each service maps to an array of `LeaseSession` objects:

```json
{
  "weather-api": [
    { "leaseId": "123", "consumer": "GCC...", "token": "kls1...", ... },
    { "leaseId": "456", "consumer": "GCC...", "token": "kls1...", ... }
  ]
}
```

**Multiple leases per service:** `acquire` appends new leases to the service's
array. This supports parallel acquisitions (e.g., CI jobs) and renewals without
losing earlier leases' remaining quota. Saving the same `leaseId` twice replaces
that entry idempotently (e.g., on retry with updated tx hash).

**Automatic migration:** If an older v1 store exists with the format
`{ "service": LeaseSession }` (single session per service), it is automatically
converted to v2 on first read. The migration is transparent and saves in v2 format.

**Git-ignored:** `.keylease/sessions.json` contains sensitive session tokens and
is git-ignored. Never commit it or share the tokens with untrusted parties.

**Relocating the store with `KEYLEASE_HOME`:** every session command (`acquire`,
`env`, `status --all`, `sessions`, `export-sessions`, `import-sessions`,
`whoami` and `doctor`) resolves the same path from `KEYLEASE_HOME`:

- Unset or empty: `<working directory>/.keylease/sessions.json` (the default).
- Absolute path: `<KEYLEASE_HOME>/.keylease/sessions.json`.
- Relative path: resolved against the working directory, so `KEYLEASE_HOME=state`
  in `/srv/app` uses `/srv/app/state/.keylease/sessions.json`.
- POSIX only: a leading `~` or `~/` expands to the home directory, so
  `KEYLEASE_HOME=~/keylease-state` uses `$HOME/keylease-state/.keylease/sessions.json`.
  A `~user` form is not expanded and stays a literal path segment.
- Windows: `~` is not expanded; use an absolute or relative path.

The `.keylease` directory is created recursively on the first write (mode
`0700` on platforms that support POSIX modes). Read-only commands such as
`sessions`, `status --all`, `env`, `export-sessions` and `whoami` do not create
it. File permissions stay `0600` for the store and its lock file.

Changing `KEYLEASE_HOME` does not migrate or delete sessions in the previous
location, and it does not touch them. Copy or re-acquire sessions explicitly if
you want them in the new directory.

```bash
# POSIX
export KEYLEASE_HOME="$HOME/.cache/keylease"

# PowerShell
$env:KEYLEASE_HOME = "$env:LOCALAPPDATA\keylease"
```
### Configuration file

For the complete `.keyleaserc.json` schema, per-key types and environment equivalents, defaults, precedence, examples, and validation errors, see the [CLI configuration file guide](./docs/config-file.md).

`keylease` reads an optional `.keyleaserc.json` from the working directory once
per invocation; a missing file is ignored. CI jobs and teams can check one in
instead of repeating the same network triple:

```json
{
  "network": "testnet",
  "rpc": "https://soroban-testnet.stellar.org",
  "contract": "CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC",
  "defaultService": "weather-api"
}
```

| Key | Meaning |
| --- | --- |
| `network` | `testnet` \| `mainnet` \| `local` |
| `rpc` | Soroban RPC endpoint override |
| `contract` | `keylease-core` contract id |
| `defaultService` | service id used when `--service` is omitted (`acquire`, `env`) |

Unknown keys, invalid JSON and values that are not non-empty strings are
rejected with a usage error naming the file, so a typo in a checked-in config
fails loudly instead of being ignored. `keylease help` and `keylease --version`
never read the file and keep working when it is broken.

Precedence for every key, highest first:

| Layer | Source |
| --- | --- |
| 1 | command-line flag (`--network`, `--rpc`, `--contract`, `--service`) |
| 2 | environment (`KEYLEASE_NETWORK`, `KEYLEASE_RPC_URL`, `KEYLEASE_CONTRACT_ID` or `KEYLEASE_CONTRACT`, `KEYLEASE_SERVICE`) |
| 3 | `.keyleaserc.json` |
| 4 | built-in default (`network=testnet`; no rpc, contract or service) |

#### Inspecting the resolved configuration

`keylease config show` prints each resolved setting and the layer that supplied
it, which makes precedence problems visible without guessing:

```text
KEY       VALUE                            SOURCE
network   testnet                          default
rpc       https://rpc.env.example          environment (KEYLEASE_RPC_URL)
contract  CC2YHTV3...UOXDA3KRC             file (.keyleaserc.json)
service   weather-api                      file (defaultService)
```

Add `--json` for per-key `{ value, source, detail }` objects. Only the four
known settings are reported, so unrelated environment values such as
`KEYLEASE_SECRET` or session tokens are never printed.

#### Writing a starter configuration

`keylease config init` writes a formatted `.keyleaserc.json` from the current
flags, prompting for missing values on an interactive terminal. Only
non-default keys are written: the default `testnet` network, an RPC URL equal
to the network default, and empty values are omitted.

```bash
keylease config init --network local --contract CC2YHTV3... --service weather-api
```

The generated content is validated with the same parser the CLI uses before it
is written. The command refuses to overwrite an existing file unless `--force`
is passed.

### Shell completions

`keylease completions <shell>` prints a static completion script for `bash`,
`zsh` or `fish` covering every command, flag and `--network` value. It only
writes to stdout:

```bash
# bash — current session
source <(keylease completions bash)
# bash — persist
keylease completions bash | sudo tee /etc/bash_completion.d/keylease >/dev/null

# zsh
keylease completions zsh > "${fpath[1]}/_keylease"

# fish
keylease completions fish > ~/.config/fish/completions/keylease.fish
```

An unknown shell exits with a usage error listing `bash`, `zsh` and `fish`.

`env` contains a bearer token for a paid lease, so it always leaves the target
file at `0600` (owner read/write). This applies when the file is created and
when an existing `.env` with wider permissions is updated; the `<file>.bak`
backup written before a rewrite gets the same `0600` mode. On platforms without
POSIX modes (e.g. Windows) the chmod is skipped and the command still succeeds.

`keylease whoami` answers "which network and contract is this terminal pointed
at?" in one command. It resolves configuration exactly like the chain commands
(`--network`/`--rpc`/`--contract` over `KEYLEASE_*`), reports `(unset)` when no
contract id is configured, and derives the consumer public key from `--secret`
without ever printing the seed. Stored sessions are listed with their expiry.

---

## Contract reference

`contracts/keylease-core` is a Soroban contract (`soroban-sdk` 30, built for
`wasm32v1-none`, 29,939-byte optimized wasm, enforced against a 30 KiB CI
budget).

### Wasm Size Budget

To keep deployment fees low and ensure execution fits safely within Soroban resource limits, CI enforces a hard budget on the compiled contract artifact (`target/wasm32v1-none/release/keylease_core.wasm`):

- **Maximum Allowed Size**: 30 KiB (30,720 bytes)
- **Current Size**: 29,939 bytes with Stellar CLI 30.0.1 and the Soroban SDK 30.0.0.
- **Enforcement**: The `contract` job in `.github/workflows/ci.yml` measures the built `.wasm` after `stellar contract build` and fails the build if the size exceeds 30 KiB. The budget leaves a small margin for build variation. `///` doc comments on entry points are embedded in the contract spec, so they cost wasm bytes; the new views are documented here and use plain `//` comments in the source.
- **Explicit Override**: For exceptional additions that justify exceeding the budget, applying the `wasm-size-override` label to the pull request with a documented explanation bypasses the size check.

| Entry point | Auth | Description |
| --- | --- | --- |
| `init(admin, token, gateway)` | admin | One-time setup with the escrow token (native SAC) and the gateway account (`admin != gateway`) |
| `set_gateway(gateway)` | admin | Immediately rotate the account allowed to commit quota (`admin != gateway`) |
| `propose_gateway(new_gateway)` | admin | Nominate the next gateway; nothing changes until the nominee accepts. Rejects the admin address with `SameAdminAndGateway` |
| `accept_gateway()` | pending gateway | Complete a gateway rotation (the nominee must authorise) and clear the pending slot |
| `set_paused(paused)` | admin | Emergency pause: while `true`, `create_lease` fails with `Paused` before any escrow moves; existing leases keep being served, revoked and settled |
| `propose_admin(new_admin)` | admin | Nominate the next admin; nothing changes until the nominee accepts |
| `accept_admin()` | pending admin | Complete a handover (the nominee must authorise) and clear the pending slot |
| `register_service(provider, service, price_per_call)` | provider | Register a new service, or re-price one you own (`price_per_call` from 1 to `MAX_PRICE_PER_CALL` = 10^12 token units, 100,000 XLM per call on the native SAC). Another provider's id → `Unauthorized` |
| `set_service_active(provider, service, active)` | provider | Pause / resume a service |
| `quote(service, calls)` | – | Price of a batch in token smallest units |
| `create_lease(consumer, service, calls, duration)` | consumer | Pulls `calls × price_per_call` into escrow, returns `u64` lease id. `consumer` must not be the contract itself; `duration` must be 60 (`MIN_LEASE_DURATION`) to 31,536,000 seconds (1 year) |
| `extend_lease(lease_id, extra_calls, extra_duration)` | consumer | Extends an active, unexpired, unsettled lease. At least one argument must be nonzero; a zero value leaves that dimension unchanged. Pulls `extra_calls × price_per_call` into the same escrow, grows `calls_limit`, `expires_at` and `price_paid`, and emits `lease_extended`. No CLI command is wired up yet |
| `use_call(lease_id, count)` | gateway | Commits served calls (clamped at `calls_limit`); emits `calls_committed` with `(calls_used, remaining)` |
| `revoke(lease_id)` | consumer | Refunds unused calls immediately |
| `revoke_expired_lease(lease_id)` | consumer | Refunds unused calls on expired leases |
| `settle(lease_id)` | – (permissionless) | After expiry/exhaustion: pays provider, refunds consumer |
| `upgrade(new_wasm_hash)` | admin | Replace the contract wasm in place (same address, same storage); emits `contract_updated`. See [Upgrades](#upgrades) |
| `get_lease(id)` · `get_leases(ids)` · `get_service(id)` · `get_config()` · `remaining_calls(id)` | – | Views used by the CLI and proxy. `get_leases` is capped at 50 IDs and preserves input order; a missing ID returns `LeaseNotFound` |
| `get_pending_admin()` | – | Returns the nominated admin as `Option<Address>`: `None` with no proposal, the pending address after `propose_admin`, and `None` again after `accept_admin` |
| `is_paused()` | – | Returns the emergency pause flag without exposing the rest of `Config`. Before `init` it returns `NotInitialized` |
| `service_count()` | – | Returns the number of distinct registered services, or zero before the first registration |
| `get_consumer_leases(consumer, start, limit)` | – | One page (`Vec<u64>`) of the lease ids `consumer` created, oldest first. See [Consumer lease index](#consumer-lease-index) |
| `list_provider_services(provider, start, limit)` | – | One page of service IDs owned by `provider`, oldest first. See [Provider service index](#provider-service-index) |
| `version()` | – | Contract ABI version as a `String`, equal to the crate version in `Cargo.toml`; callable before `init` |

`version()` follows semver on the contract ABI: **patch** for internal fixes
with no interface change, **minor** for additive changes (new entry points,
views, error variants or events), **major** for breaking changes (removed or
renamed entry points, changed arguments or storage layout). Bump
`contracts/keylease-core/Cargo.toml` with every contract change; clients should
refuse a major version they do not recognise.

#### Service ownership

A service id belongs to the provider that first registered it. Only that
provider can change it afterwards:

- `register_service` by the owner updates the price (and marks the service
  active, as it always has);
- `register_service` by any other provider fails with `Unauthorized` and leaves
  the stored service (name, price, provider, status) untouched, so nobody can
  redirect another provider's future lease payouts;
- `set_service_active` has the same owner check.

Existing leases are never affected by a re-price: each lease snapshots its
`provider` and escrowed `price_paid` at `create_lease`, and settlement pays
that snapshot.

#### Consumer lease index

`create_lease` appends each new lease id to its consumer's index in the same
invocation, so the index and the lease commit or fail together.
`get_consumer_leases(consumer, start, limit) -> Vec<u64>` reads it:

- **Ordering:** ascending creation order, which is also ascending lease id. The
  index is append-only, so a position never changes once written.
- **`start`** is a zero-based offset into that list; **`limit`** is the page
  size, clamped to `MAX_CONSUMER_LEASES_PAGE` (**50**). `limit = 0`, or a
  `start` at or past the end, returns an empty page (no error).
- To walk every lease, call with `start = 0`, then `start += page.len()` until a
  page is shorter than the clamped limit.
- Settled and revoked leases stay listed; use `get_lease` for their status.

Storage is one persistent `ConsumerLeases(Address)` count plus one
`ConsumerLease(Address, u32)` entry per lease, so `create_lease` does constant
work and a page read touches at most 51 entries regardless of how many leases
a consumer has. Both get the same TTL policy as leases (set on write, extended
on read).

#### Provider service index

`register_service` appends a service ID to the registering provider's
append-only index only on its first registration. Repricing an existing
service does not create duplicates. `list_provider_services(provider, start,
limit) -> Vec<String>` returns one page in registration order. The page size is
clamped to `MAX_PROVIDER_SERVICES_PAGE` (**50**); a zero limit or a start at or
beyond the end returns an empty page.

The index uses one persistent `ProviderServices(Address)` count and one
`ProviderService(Address, u32)` entry per service. A page reads at most 51
persistent entries (the count plus 50 service positions), independent of how
many services that provider owns. The count and entries receive the same
month-long TTL on write and are extended on read. This bounded read cost lets
clients enumerate a provider's services without downloading and filtering the
global service list.

#### Upgrades

`upgrade(new_wasm_hash)` requires the admin's authorisation and swaps the
executable of this contract instance via the Soroban deployer
(`update_current_contract` with a wasm hash). The address, the escrowed token
balance, instance storage and every persistent entry are untouched. The wasm
must already be uploaded (`stellar contract upload`), otherwise the host traps
and nothing changes. The swap applies when the invocation succeeds, and
`contract_updated` (topics `(contract_updated, admin)`, data a map
`{ new_wasm_hash, previous_version }`, where `previous_version` is the
`version()` of the code being replaced) is published in the same invocation.
See the [runbook](./docs/runbook.md#6-watching-contract-upgrades). Executable references are deliberately not
accepted. The risk model is in [SECURITY.md](./SECURITY.md#contract-upgrades).

**Migration note (0.2.0 → 0.3.0).** 0.3.0 is additive: it adds the `upgrade`
and `get_consumer_leases` entry points, the `ConsumerLeases`/`ConsumerLease`
storage keys and the `contract_updated` event, and tightens the
`register_service` ownership check. No existing key or stored type changed, so
0.2.0 state reads unchanged. A 0.2.0 deployment cannot be upgraded in place,
because it has no `upgrade` entry point; it needs a fresh deploy. From 0.3.0
on, upgrades keep the address. Leases created before 0.3.0 (or before an
upgrade that introduced the index) are not in any consumer index; the index
only covers leases created by a version that maintains it. Before every
upgrade:

1. Build the new wasm reproducibly (`stellar contract build`) from a reviewed
   tag and compare its hash with the hash you are about to install.
2. Check storage compatibility: no `DataKey` variant or stored struct
   (`Config`, `Service`, `Lease`) may be removed, reordered or retyped, and new
   fields need a migration path. `upgrade` itself must stay in the new wasm, or
   the contract becomes immutable.
3. Deploy the same wasm to testnet over a copy of real state, upgrade, and run
   `get_config`, `get_service`, `get_lease`, `get_consumer_leases`,
   `list_provider_services` and a full `create_lease → use_call → settle`
   cycle against it.
4. Upload the wasm, call `upgrade`, then confirm `version()` and the
   `contract_updated` event show what you expect.

**Migration note (0.3.0 → 0.4.0).** 0.4.0 adds the
`list_provider_services` view and its provider count/position keys; it does not
change the layout of `Config`, `Service`, or `Lease`, or reorder existing
`DataKey` variants. Only services first registered after upgrade are indexed;
existing service records are not backfilled and repricing them does not add
them to the index. Operators should plan a fresh deploy if complete historical
provider indexes are required.

**Migration note (0.4.0 → 0.5.0).** 0.5.0 adds `calls_served` and `revenue` to
`Service`, plus the `get_pending_admin` and `is_paused` views. Because the stored
`Service` record changed shape, existing 0.4.0 service entries need an explicit
migration before the new code reads them. Plan a fresh deploy (or a migration
transaction that rewrites each service with both counters at zero) instead of
upgrading a live deployment in place. Services registered by 0.5.0 start both
counters at zero, and re-pricing an existing 0.5.0 service preserves them.

`get_config()` returns the complete `Config`, so Soroban must decode that
record for the view. Entry points that only need to reject calls before
initialization (`register_service` and `set_service_active`) now check whether
the config key exists rather than decoding the whole record; they still extend
the instance TTL. On the Soroban SDK 29 native test harness, the CPU-budget
regression measured 43,749 instructions for the presence check versus 44,911
for loading the full config (about 2.6% fewer). Exact instruction counts can
vary with SDK/host versions.

Storage: `Config`, the pending admin (`PendingAdmin`, set by `propose_admin`)
and the pending gateway (`PendingGateway`, set by `propose_gateway`) in
instance storage; `Service(String)`, `Lease(u64)`,
`ConsumerLeases(Address)`, `ConsumerLease(Address, u32)`,
`ProviderServices(Address)`, and `ProviderService(Address, u32)` as persistent
entries with TTL bumps (`MIN_TTL` 7 days, `EXTEND_TO` 30 days).
The bump happens on writes (`register_service`, `create_lease`, `use_call`, …)
and on reads: `load_config`, `load_service` and `load_lease` extend the entry
when its TTL falls below `MIN_TTL`, so a lease that is only ever simulated or
read stays alive. Service lifetime statistics live in the `Service` record:
`use_call` adds served calls, while `settle` and `revoke` add the provider's
payout. Both use checked arithmetic and fail with `InvalidAmount` on overflow,
which reverts the whole invocation. `extend_ttl` is a no-op above the threshold, so the hot read
path costs one storage access and no write.

### Event catalogue

The contract publishes `init`, `gateway`, `gateway_proposed`, `gateway_changed`,
`admin_proposed`, `admin_changed`, `paused`, `unpaused`, `contract_updated`,
`service_registered`, `lease_created`, `calls_committed`, `lease_revoked` and
`lease_settled`. The [contract event schema](./docs/event-schema.md) gives each
event's topics, data payload and trigger, the current event version, and a
decoding example for the Stellar SDK.

Escrow invariant: the contract only ever pays out `price_paid` once per lease,
split as `used/total` to the provider and `(total-used)/total` to the consumer.

### Emergency pause

`set_paused(true)` is the admin's circuit breaker for new exposure. It is the
only entry point the flag affects: `create_lease` returns `Error::Paused`
before the escrow transfer, so no tokens move and no lease id is allocated.
Everything that unwinds existing exposure keeps working — `use_call`,
`revoke`, `settle`, `quote`, `register_service`, `set_service_active` and every
view — and escrow is never touched, so prepaid leases can still be consumed,
revoked and settled while the contract is paused. Resuming with
`set_paused(false)` needs no other state change. Each transition emits `paused`
or `unpaused` with the acting admin in the topic and the new state as the
payload, and `get_config()` exposes `paused`. The pause is admin-only, so treat
it as an incident-response action and record why it was taken (see
[SECURITY.md](./SECURITY.md)).

### Contract errors

Contract failures are typed (`Error` enum) and surface in the CLI/proxy as
`Error(Contract, #n)`. The numeric codes are part of the ABI and are only ever
appended, so the table below is stable across additive releases. The
[contract error code reference](./docs/contract-errors.md) gives every code's
exact name, typical cause, fix and CLI message, and which errors the CLI
checks locally:

| Code | Variant | Meaning |
| --- | --- | --- |
| 1 | `AlreadyInitialized` | init ran more than once |
| 2 | `NotInitialized` | init has not run |
| 3 | `UnknownService` | Service id was never registered |
| 4 | `ServiceInactive` | Service paused by its provider |
| 5 | `LeaseNotFound` | No lease with that id |
| 6 | `LeaseInactive` | Lease revoked or settled |
| 7 | `LeaseExpired` | Lease past expires_at |
| 8 | `LeaseNotSettleable` | settle before expiry/exhaustion |
| 9 | `AlreadySettled` | Escrow already paid out |
| 10 | `InvalidCalls` | Zero or out-of-range calls |
| 11 | `InvalidDuration` | Zero or out-of-range lifetime |
| 12 | `InvalidPrice` | Non-positive service price |
| 13 | `InvalidAmount` | Amount multiplication overflow |
| 14 | `Unauthorized` | Service ownership or admin handover validation failed |
| 15 | `InvalidConsumer` | Consumer is the contract itself |
| 16 | `BatchTooLarge` | More than 50 leases in a settlement batch |
| 17 | `InvalidService` | Empty, invalid or overlong service id |
| 18 | `SameAdminAndGateway` | Identical admin and gateway at init |
| 19 | `Paused` | New leases blocked by emergency pause |
| 10–13 | `InvalidCalls`, `InvalidDuration`, `InvalidPrice`, `InvalidAmount` | Argument validation |
| 14 | `Unauthorized` | Caller does not own the service it tried to change (`register_service`, `set_service_active`), or no admin handover is pending |
| 9 | `AlreadySettled` | Escrow already paid out; also rejects `extend_lease` |
| 10–13 | `InvalidCalls`, `InvalidDuration`, `InvalidPrice`, `InvalidAmount` | Argument validation; `extend_lease` uses 10 when both extension arguments are zero or `calls_limit` would overflow, 11 when expiry would overflow and 13 when the top-up price would overflow |
| 15 | `InvalidConsumer` | `create_lease` consumer is the contract's own address |
| 16 | `BatchTooLarge` | `settle_many` got more than `MAX_SETTLE_BATCH` (50) ids |
| 17 | `InvalidService` | Service id is empty, over 64 bytes or has a byte outside `[A-Za-z0-9._-]` |
| 18 | `SameAdminAndGateway` | `init` or `set_gateway` was given the admin's address as gateway |
| 19 | `Paused` | `create_lease` while the admin has paused new leases |

The source contract is **0.5.0**. Existing codes 1–16 retain their values;
17–19 complete variants referenced by the merged source. The existing testnet
WASM exposes only 1–14. This change does not redeploy it. See the
[complete trigger and CLI mapping matrix](./docs/contract-error-coverage.md)
for executable coverage, compatibility and the separate host-auth error path.

Escrow invariant: the contract only ever pays out `price_paid` once per lease,
split as `used/total` to the provider and `price_paid - payable` to the consumer.
Both `settle` and `revoke` share the same `calculate_payout` helper; any rounding
dust from integer division truncation is awarded to the consumer refund,
guaranteeing `payable + refund == price_paid`.

---

## Proxy configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `KEYLEASE_UPSTREAM_URL` | yes | – | Protected API base URL (path prefixes are preserved) |
| `KEYLEASE_CONTRACT_ID` | yes | – | `keylease-core` contract id (a 56-character `C...` address). A malformed value, such as a truncated id or an account `G...` address, stops startup with a `ProxyConfigError` that names the value |
| `KEYLEASE_NETWORK` | no | `testnet` | `testnet` \| `mainnet` \| `local` |
| `KEYLEASE_RPC_URL` | no | network default | Soroban RPC endpoint override |
| `KEYLEASE_GATEWAY_SECRET` | no | – | Seed of the registered gateway; enables on-chain `use_call` commits. Omit to enforce quota locally only |
| `KEYLEASE_QUOTA_BATCH` | no | `50` | Buffered calls before committing on chain |
| `KEYLEASE_QUOTA_FLUSH_MS` | no | `10000` | Periodic quota commit interval |
| `KEYLEASE_CACHE_TTL_MS` | no | `30000` | Lease-state cache TTL |
| `KEYLEASE_UPSTREAM_TIMEOUT_MS` | no | `15000` | Per-request upstream timeout in milliseconds. `0` disables the timeout; expired requests map to `504 gateway_timeout` |
| `KEYLEASE_RESPONSE_HEADER_TIMEOUT_MS` | no | `15000` | Maximum time to wait for upstream response headers, in milliseconds. `0` disables this deadline; expired requests map to `504 gateway_timeout`. The overall upstream timeout still applies to the response body |
| `KEYLEASE_MAX_BODY_BYTES` | no | `33554432` (32 MiB) | Maximum allowed request body size in bytes |
| `KEYLEASE_KEEP_ALIVE_TIMEOUT_MS` | no | `72000` | Inbound socket keep-alive window in milliseconds; short windows resist slowloris-style connection holding. Accepted range: `1`–`3600000` |
| `KEYLEASE_REQUEST_TIMEOUT_MS` | no | `300000` | Deadline for receiving an entire inbound request, in milliseconds. An expired request is answered with `408 request_timeout` JSON. Accepted range: `1`–`3600000` |
| `KEYLEASE_ALLOWED_METHODS` | no | `GET,POST,PUT,PATCH,DELETE` | Comma-separated HTTP methods the gateway forwards, case-insensitive (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`). Any other method, such as `TRACE`, is refused with `405 method_not_allowed` and an `Allow` header before the token is checked, so no lease call is consumed. `HEAD` is allowed whenever `GET` is, and `OPTIONS` is always accepted: CORS preflights are answered locally and a plain `OPTIONS` still needs a lease token. An unknown or empty entry stops startup |
| `KEYLEASE_CORS_ALLOWED_ORIGINS` | no | `*` | Comma-separated origins allowed by CORS, or `*` to allow any origin. A wildcard cannot be combined with credentials |
| `KEYLEASE_CORS_ALLOWED_HEADERS` | no | `authorization,content-type,x-request-id` | Comma-separated request header names echoed by preflight responses. Use `*` to echo the requested headers on non-credentialed requests |
| `KEYLEASE_CORS_ALLOW_CREDENTIALS` | no | `false` | `true` to send `Access-Control-Allow-Credentials: true`; requires explicit `KEYLEASE_CORS_ALLOWED_ORIGINS` |
| `KEYLEASE_CORS_MAX_AGE_SECONDS` | no | `600` | `Access-Control-Max-Age` for preflight responses; accepted range `0`–`86400` |
| `KEYLEASE_TRUST_PROXY` | no | `false` | Trusted edge proxies for `x-forwarded-*`: `true`, a hop count, or a comma-separated IP/CIDR list. When off, inbound `x-forwarded-*` headers are dropped and rebuilt from the socket. Behind nginx, use nginx's address (e.g. `127.0.0.1`); see [Running behind nginx](docs/runbook.md#6-running-behind-nginx) |
| `KEYLEASE_MAX_INFLIGHT` | no | `1024` | Maximum concurrent proxied requests. Excess requests get `503` with `Retry-After: 1` before any quota is charged; `0` disables the cap |
| `KEYLEASE_MAX_CONCURRENT_PER_LEASE` | no | `0` | Maximum concurrent in-flight requests per lease id (`0` means unlimited). Excess requests get `429 concurrent_limit_exceeded` with `Retry-After: 1` without charging quota |
| `KEYLEASE_SERVICE_ID` | no | – | Optional upstream service identifier. When set, verifies that the lease was issued for this service (mismatches get `403 lease_service_mismatch`). Omitting this variable restores permissive behavior |
| `KEYLEASE_RATE_LIMIT_PER_MINUTE` | no | `0` | Optional per-lease token-bucket rate limit in requests per minute (`0` disables). Denied requests get `429 rate_limited` with `Retry-After` without consuming quota |
| `KEYLEASE_CIRCUIT_BREAKER_THRESHOLD` | no | `5` | Consecutive upstream failures before the circuit opens and fails fast with `503 upstream_unavailable` without consuming quota (`0` disables) |
| `KEYLEASE_CIRCUIT_BREAKER_COOLDOWN_MS` | no | `30000` | Circuit breaker cooldown in milliseconds before probing upstream recovery (half-open state) |
| `KEYLEASE_FORWARD_AUTH` | no | `false` | Forward the caller's bearer token upstream |
| `KEYLEASE_FORWARD_HEADERS` | no | (empty) | Comma-separated additional request header names to forward upstream beyond the default allowlist |
| `KEYLEASE_FORWARD_TRACE_HEADERS` | no | `false` | `true` to validate and forward W3C `traceparent` and `tracestate` headers upstream |
| `KEYLEASE_PROBLEM_JSON` | no | `false` | `true` to return RFC 9457 `application/problem+json` error bodies; see [Proxy reference](docs/proxy-reference.md#error-codes) |
| `KEYLEASE_METRICS_ENABLED` | no | `false` | Expose Prometheus metrics on `/metrics`; see [Proxy reference](docs/proxy-reference.md#prometheus-metrics) |
| `KEYLEASE_ADMIN_TOKEN` | no | – | Bearer token that enables `POST /admin/cache/flush`; unset disables the endpoint |
| `KEYLEASE_SHUTDOWN_TIMEOUT_MS` | no | `10000` | Graceful shutdown drain timeout in milliseconds |
| `PORT` / `HOST` | no | `8080` / `0.0.0.0` | Listen address |

The on-chain quota sink tracks at most 10,000 distinct leases in its pending batch by default. It flushes pending calls early when that bound is reached.

Metrics are disabled by default. Enabling `KEYLEASE_METRICS_ENABLED=true` exposes
the Prometheus endpoint documented in [docs/proxy-reference.md](./docs/proxy-reference.md),
including every metric name, label and histogram bucket plus a scrape example.

### Responses

The complete list of proxy-generated error codes, their HTTP statuses,
retryability and `Retry-After` rules is in
[Proxy reference: error codes](./docs/proxy-reference.md#error-codes).

| Status | Meaning |
| --- | --- |
| `200` | Health check (`/healthz`) or readiness probe (`/readyz`) |
| `3xx` | Upstream redirect (e.g. 301, 302); forwarded as-is with unmodified `Location` header (`redirect: "manual"` prevents SSRF) |
| `401 missing_token` / `invalid_token` / `token_expired` | Bearer token absent, malformed, forged or expired |
| `403 lease_not_found` / `lease_inactive` / `lease_expired` / `consumer_mismatch` | On-chain lease does not permit this call |
| `403 lease_service_mismatch` | Lease was issued for a different service than the configured `KEYLEASE_SERVICE_ID` |
| `403 quota_exhausted` | The lease's call limit has been spent (on chain, locally, or both) |
| `429 rate_limited` | Per-lease token bucket rate limit exceeded. Includes `Retry-After` header indicating wait seconds until refill; quota is untouched |
| `503 verification_unavailable` | Soroban RPC could not be reached (fail closed) or `/readyz` has no reachable state. Includes `Retry-After`, rounded up from the configured cache TTL and capped at 30 seconds |
| `503 upstream_unavailable` | Upstream circuit breaker is open due to consecutive failures. Fails fast with `Retry-After` without consuming lease quota |
| `405 method_not_allowed` | The method is not in `KEYLEASE_ALLOWED_METHODS`; rejected before verification with an `Allow` header, so no call is consumed |
| `426 upgrade_required` | `Connection: upgrade` requests (e.g. WebSocket) are not supported; rejected before verification, so no call is consumed. The response carries `Upgrade: HTTP/1.1` |
| `502 bad_gateway` / `504 gateway_timeout` | Upstream failure (only after the lease passed); `504` is produced when `KEYLEASE_UPSTREAM_TIMEOUT_MS` or `KEYLEASE_RESPONSE_HEADER_TIMEOUT_MS` elapses |

### Body encoding

Node's `fetch` transparently decompresses `gzip`/`br` upstream responses, so the
proxy forwards the decoded body and **normalises the headers** rather than
forwarding compressed bytes: `content-encoding` is stripped, and
`content-length` is regenerated from the bytes actually sent (and omitted for
the empty bodies of `HEAD`, `204` and `304` responses). Clients and caches never
receive encoding metadata that disagrees with the body.

Every response carries `x-request-id`: a valid inbound value (1-128 chars of `A-Za-z0-9._:~+=/-`) is reused, anything else is replaced by a generated UUID. It is also forwarded upstream and appears in denial logs.
Allowed responses carry `x-keylease-lease-id` and `x-keylease-calls-remaining`.
Forwarded upstream requests forward an explicit allowlist of safe request headers (`accept`, `accept-charset`, `accept-encoding`, `accept-language`, `content-type`, `content-encoding`, `content-language`, `range`, `user-agent`, and conditional `if-*` headers), plus `authorization` when `KEYLEASE_FORWARD_AUTH=true`. Additional headers can be forwarded by configuring `KEYLEASE_FORWARD_HEADERS`. Hop-by-hop headers, client-supplied `x-keylease-*` headers, and `x-forwarded-*` headers are stripped to prevent spoofing; proxy metadata is set explicitly.
Once lease verification succeeds, the call remains consumed even if the client disconnects or the upstream request fails; aborted calls are not refunded.
`/healthz` and `/readyz` endpoints provide health and readiness probes without requiring bearer tokens and are never forwarded upstream.
On `SIGHUP` the proxy re-reads the `KEYLEASE_CORS_*` settings from its environment and swaps them in for the next request, without dropping requests already in flight or clearing the lease cache. The new values are validated first; if they are invalid the error is logged and the previous policy stays. The listener is detached on shutdown. A process cannot see environment changes made by another process, so this helps when the environment object itself changes (for example when the proxy is embedded via `startProxy(env)`); a change to a container's environment still needs a restart.

CORS preflight requests are answered before verification with `204`, an `Access-Control-Allow-Methods` list and the configured `Access-Control-Allow-Headers`/`Access-Control-Allow-Origin` allowlists; browser responses also expose `x-request-id`, `x-keylease-lease-id` and `x-keylease-calls-remaining`. A plain `OPTIONS` request without `Access-Control-Request-Method` is not a preflight and still requires a lease token.
Multi-valued upstream response headers such as `vary`, `link` and `warning` are combined with `, ` rather than overwritten; multiple `set-cookie` values keep one field line each.

---

## Deployments

Nothing in this project holds mainnet value until an audit is announced (see
[SECURITY.md](./SECURITY.md)); the concrete gates and sign-off are in
[docs/mainnet-readiness.md](./docs/mainnet-readiness.md).

Operators: [docs/runbook.md](./docs/runbook.md) covers the startup checklist,
HTTP 5xx diagnostics, quota drift and crash recovery, gateway key rotation and
restarting without losing calls.

Contributors and integrators: [docs/troubleshooting.md](./docs/troubleshooting.md)
maps CLI codes, `Error(Contract, #n)` variants and proxy 401/403 denials to the
exact command or configuration change that fixes them.

Current deployment status:

| Component | Network / host | Address or URL |
| --- | --- | --- |
| `keylease-core` contract | Stellar Testnet | [`CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC`](https://stellar.expert/explorer/testnet/contract/CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC) |
| Escrow token | Stellar Testnet | native SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Registered service | Stellar Testnet | `weather-api` @ `1000` stroops / call |
| Demo lease | Stellar Testnet | lease `1` — 25 calls prepaid (25 000 stroops escrow) |
| Reference `@keylease/proxy` instance | – | Not hosted yet — run locally per [Quickstart](#quickstart) |
| `@keylease/cli` | npm registry | Not published (`@keylease` scope) — install from source per [Development](#development) |

Deployment record (source of truth: [`deployments.json`](./deployments.json)):

| Step | Transaction |
| --- | --- |
| `uploadContractWasm` | [`327114239efac079e49f140014020135829f2c150ad9c9dbf07fdf449613dc47`](https://stellar.expert/explorer/testnet/tx/327114239efac079e49f140014020135829f2c150ad9c9dbf07fdf449613dc47) |
| `createCustomContract` | [`1b94fb4522214f11b1548a54b921af9435b4cb9690474d8d4552c1cb669c6f7f`](https://stellar.expert/explorer/testnet/tx/1b94fb4522214f11b1548a54b921af9435b4cb9690474d8d4552c1cb669c6f7f) |
| `init(admin, token, gateway)` | [`f5ed865b9cebd467f5af645148cca3eae73ad3e11869a63a90bfb92bd4a26c08`](https://stellar.expert/explorer/testnet/tx/f5ed865b9cebd467f5af645148cca3eae73ad3e11869a63a90bfb92bd4a26c08) |
| `register_service(weather-api, 1000)` | [`5d934e16163a52122731ae40b315bb08b4430bc8bd12280f6655c9d1229d54ee`](https://stellar.expert/explorer/testnet/tx/5d934e16163a52122731ae40b315bb08b4430bc8bd12280f6655c9d1229d54ee) |
| `create_lease(consumer, weather-api, 25, 86400)` | [`8aea8f39f4d75adfa76416e2e98b03644acddaf4be449cc145f5253ba29d3db3`](https://stellar.expert/explorer/testnet/tx/8aea8f39f4d75adfa76416e2e98b03644acddaf4be449cc145f5253ba29d3db3) |

Wasm: `b8c0874e05e61a49e5ea2ac9961289946f14260cc036fb34930440c0bc1a30bd`
(13 836 bytes). Public role accounts are listed in `deployments.json`; their
seeds live only in the git-ignored `.keylease/testnet-accounts.json`.

Reproduce from scratch:

```bash
pnpm contract:test && pnpm contract:build && pnpm deploy:testnet
```

---

## Repository layout

```
keylease-gateway/
├── contracts/
│   └── keylease-core/                 # Soroban contract (Rust)
│       ├── Cargo.toml
│       ├── rust-toolchain.toml        # stable + wasm32v1-none
│       └── src/{lib.rs,test.rs}
├── packages/
│   ├── cli/                           # @keylease/cli
│   │   ├── scripts/deploy-testnet.mjs # upload/create/init/register/demo lease
│   │   └── src/{index,token}.ts
│   │       ├── commands/{lease,status,lifecycle}.ts
│   │       └── client/soroban.ts
│   └── proxy/                         # @keylease/proxy
│       └── src/{index,server,verifier,quota,cache}.ts
├── docs/
│   ├── architecture.md                # trust boundaries, threat model, verification sequence
│   ├── migration.md                   # migrating from static API keys to KeyLease leases
│   ├── runbook.md                     # operator runbook: startup, 5xx, quota, rotation
│   ├── troubleshooting.md             # CLI, contract, and proxy error reference
│   └── mainnet-readiness.md           # mainnet gates, solvency checks, drill, sign-off
├── deployments.json                   # testnet contract ids + tx hashes
├── .github/workflows/ci.yml           # TS: lint/build/tsc/test · Rust: cargo test + wasm
├── .github/workflows/security.yml     # PR malware scan (ClamAV) + dependency review
├── .github/workflows/binary-guard.yml # reject PRs that commit binaries or executables
├── package.json                       # pnpm scripts: build / test / lint / typecheck / deploy
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── LICENSE (MIT)
├── README.md
└── CONTRIBUTING.md
```

For a command-first walkthrough covering prerequisites, workspace scripts, tests,
and running the proxy against a local or Testnet contract, see the
[local development guide](./docs/development.md).

## Development

```bash
pnpm contract:test # cargo test against a real SAC instance
pnpm contract:build# stellar contract build (wasm32v1-none)
pnpm build         # tsc emit for both packages (topological order)
pnpm test          # vitest: package tests + PR-title rules
pnpm lint          # eslint (flat config, typescript-eslint); warnings fail
pnpm typecheck     # build, then tsc --noEmit in every package
```

TypeScript tests never touch the network: the CLI injects a fake `SorobanRpc`
client, and the proxy injects a fake `LeaseStateProvider`, a fake quota
committer, a fake `fetch` and a fake clock. The contract tests run against a
real SAC instance registered in the Soroban test environment.

### Contract schema used by this repo

```rust
init(admin: Address, token: Address, gateway: Address)
register_service(provider: Address, service: String, price_per_call: i128) -> Service
set_service_active(provider: Address, service: String, active: bool) -> Service
create_lease(consumer: Address, service: String, calls: u32, duration: u64) -> u64
extend_lease(lease_id: u64, extra_calls: u32, extra_duration: u64) -> Lease
use_call(lease_id: u64, count: u32) -> Lease
revoke(lease_id: u64) -> Lease
settle(lease_id: u64) -> Lease
get_consumer_leases(consumer: Address, start: u32, limit: u32) -> Vec<u64>
list_provider_services(provider: Address, start: u32, limit: u32) -> Vec<String>
upgrade(new_wasm_hash: BytesN<32>)
```

`Lease` struct: `id, service, provider, consumer, calls_limit, calls_used,
expires_at (unix seconds), active, settled, price_paid (i128)`.

`Service` struct: `service, provider, price_per_call, active, lease_count,
calls_served, revenue`. `calls_served` counts calls actually committed by
`use_call`, including leases from different consumers; a commit clamped at the
lease limit adds only the calls that were still available. `revenue` is the
lifetime total paid to the provider by `settle` and `revoke`, in token smallest
units. Both counters start at zero, use checked arithmetic and keep their values
when the provider re-prices the service.

## Contributing

PRs welcome — read [CONTRIBUTING.md](./CONTRIBUTING.md) for setup, coding
conventions and the issue templates (trivial 100 / medium 150 / high 200
points). Shipped and unreleased changes are tracked in
[CHANGELOG.md](./CHANGELOG.md). Found a security issue (token forgery, quota
bypass, escrow payout, RPC spoofing)? Follow [SECURITY.md](./SECURITY.md)
instead of opening a public issue.

CLI human-readable output is checked against fixtures in
`packages/cli/test/golden/`. After intentionally changing command formatting,
run `UPDATE_GOLDEN=1 pnpm --filter @keylease/cli test` to regenerate the
fixtures, review the fixture diff, then run `pnpm --filter @keylease/cli test`
without the variable. JSON output is validated separately with schema
assertions rather than golden files.

## Community

Questions, ideas, or just want to follow along? Open a
[GitHub issue](https://github.com/KeyLease-Security/keylease-gateway/issues) —
everything is tracked in the open.

## Maintainers

| Maintainer | Role | Contact |
| --- | --- | --- |
| [KeyLease-Security](https://github.com/KeyLease-Security) | Project owner | [GitHub issues](https://github.com/KeyLease-Security/keylease-gateway/issues) |

## Contributors

<a href="https://github.com/KeyLease-Security/keylease-gateway/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=KeyLease-Security/keylease-gateway" alt="Contributors" />
</a>

## License

[MIT](./LICENSE)
