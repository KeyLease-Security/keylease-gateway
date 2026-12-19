# Architecture and threat model

This document explains how the KeyLease gateway is put together, which
components are trusted with what, and what the existing security controls do —
and do not — guarantee. It is descriptive: it documents the implementation in
this repository, not a promise of properties the code does not provide.

The project is **pre-1.0 and has not been independently audited** (see
[SECURITY.md](../SECURITY.md)).

## Components and trust boundaries

The request-path diagram and the numbered component walkthrough are kept in
the README's [Architecture](../README.md#architecture) section. The same path
as a sequence of calls:

```mermaid
sequenceDiagram
    participant C as Client
    participant CLI as @keylease/cli
    participant X as keylease-core (Soroban)
    participant T as SAC token (XLM)
    participant P as @keylease/proxy
    participant U as Upstream API

    C->>CLI: keylease acquire --service weather-api --calls 100 --secret S…
    CLI->>X: create_lease(consumer, service, 100, 3600)
    X->>T: transfer(consumer → contract, 100 × price_per_call)
    X-->>CLI: lease_id = 2
    CLI-->>C: kls1.<payload>.<ed25519 signature>

    C->>P: GET /v1/weather (Authorization: Bearer kls1.…)
    P->>P: verify ed25519 signature + expiry (offline)
    P->>X: simulate get_lease(2)  (cached ≤ 30s)
    X-->>P: { consumer, calls_limit, calls_used, expires_at, active }
    P->>U: forwarded request + x-keylease-* headers
    U-->>P: response
    P-->>C: response + x-keylease-calls-remaining
    P->>X: use_call(2, n)   (batched, gateway-signed)
```

### Proxied request verification sequence

The diagram below traces a single proxied request through
`packages/proxy/src/server.ts`, `packages/proxy/src/verifier.ts`,
`packages/cli/src/token.ts`, `packages/proxy/src/cache.ts`, and
`packages/proxy/src/quota.ts`, including cache hits/misses, single-flight RPC
coalescing, denial branches, and asynchronous `use_call` batching:

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Proxy server
    participant V as LeaseVerifier
    participant Cache as TTL and Denial Cache
    participant RPC as Soroban RPC / keylease-core
    participant Q as OnChainQuota
    participant U as Upstream API

    C->>P: HTTP request with Authorization Bearer token
    P->>V: verifyAuthorization(header)
    V->>V: Extract Bearer token and verify kls1 payload, ed25519 signature, iat/exp

    alt Missing, malformed, or forged token
        V-->>P: 401 missing_token or invalid_token
        P-->>C: 401 JSON error
    else Token expired or iat beyond clock skew
        V-->>P: 401 token_expired
        P-->>C: 401 JSON error
    else Token valid offline
        V->>Cache: Lookup lease_id (or serviceId:leaseId)
        alt Cache HIT
            Cache-->>V: Cached LeaseState
        else Cache MISS
            V->>Cache: Check denialCache (missing leases cached up to 5s)
            alt Denial cache HIT
                Cache-->>V: Cached LeaseNotFoundError
                V-->>P: 403 lease_not_found
                P-->>C: 403 JSON error
            else Single-flight RPC read
                Note over V,RPC: Coalesces concurrent misses for the same key via inFlight map
                V->>RPC: Simulate get_lease(lease_id)
                alt Lease does not exist
                    RPC-->>V: LeaseNotFoundError
                    V->>Cache: Store in denialCache (min(ttl, 5s))
                    V-->>P: 403 lease_not_found
                    P-->>C: 403 JSON error
                else RPC unreachable or error
                    RPC-->>V: RPC error (fail closed)
                    V-->>P: 503 verification_unavailable (Retry-After)
                    P-->>C: 503 JSON error
                else LeaseState returned
                    RPC-->>V: LeaseState
                    V->>Cache: Store with TTL min(KEYLEASE_CACHE_TTL_MS, untilExpiry)
                end
            end
        end

        Note over V: Validate service, ownership, status, expiry, and quota in order
        alt Wrong service (KEYLEASE_SERVICE_ID mismatch)
            V-->>P: 403 lease_service_mismatch
            P-->>C: 403 JSON error
        else Consumer mismatch
            V-->>P: 403 consumer_mismatch
            P-->>C: 403 JSON error
        else Lease revoked or inactive
            V-->>P: 403 lease_inactive
            P-->>C: 403 JSON error
        else Lease expired on chain
            V-->>P: 403 lease_expired
            P-->>C: 403 JSON error
        else Quota exhausted (max(callsUsed, localCalls) >= callsLimit)
            V-->>P: 403 quota_exhausted
            P-->>C: 403 JSON error
        else Rate limit exceeded (optional per-lease bucket)
            V-->>P: 429 rate_limited (Retry-After, quota untouched)
            P-->>C: 429 JSON error
        else Admitted
            V->>V: Increment local counter (consume)
            V->>Q: record(lease_id) (fire-and-forget enqueue)
            V-->>P: ok (lease, remainingCalls)
            P->>U: Forward sanitized request + x-keylease-* headers
            U-->>P: Upstream response
            P-->>C: Response + x-keylease-lease-id, x-keylease-calls-remaining
        end
    end

    Note over Q,RPC: Asynchronous batch commit (does not block the client response)
    Q->>RPC: Batched use_call(lease_id, count) on batch size, flush interval, or close()
```

The five trust boundaries, plus the untrusted upstream response source:

```mermaid
flowchart LR
    subgraph B1["Boundary 1 — untrusted client"]
        C["Client<br/>consumer seed (CLI only)<br/>kls1 bearer token"]
    end
    subgraph B2["Boundary 2 — proxy operator"]
        P["@keylease/proxy<br/>gateway secret<br/>local quota counters"]
    end
    subgraph B3["Boundary 3 — external RPC"]
        R["Soroban RPC<br/>(read responses are not authenticated)"]
    end
    subgraph B4["Boundary 4 — contract"]
        K["keylease-core<br/>services · leases · escrow<br/>admin + gateway auth"]
    end
    subgraph B5["Boundary 5 — token contract"]
        S["SAC token<br/>SEP-41 transfers"]
    end
    U["Upstream API<br/>(untrusted response source)"]

    C -->|"bearer token"| P
    C -->|"signed create_lease / revoke"| R
    P -->|"simulate get_lease,<br/>submit use_call"| R
    R -->|"state & ledger time"| K
    K -->|"escrow transfer / refund"| S
    P -->|"verified, quota-charged request"| U
```

### 1. Client (untrusted)

The client is a developer machine or CI job holding:

- the **consumer secret seed**, used by `@keylease/cli` to sign
  `create_lease`/`revoke` transactions and to mint `kls1` session tokens, and
- the **session bearer token** itself.

Nothing about the client is trusted. The proxy never sees the seed; it only
accepts a token whose ed25519 signature verifies against the `consumer` public
key embedded in the token, and then asks the chain whether that consumer
actually owns the referenced lease. A client can always spend its own lease,
replay its own token, share it, or waste its own quota — that is inherent to a
bearer credential.

### 2. Proxy (trusted for accounting, not for custody)

`@keylease/proxy` reads its configuration from the environment, verifies
requests and forwards them. It holds:

- `KEYLEASE_GATEWAY_SECRET` — the Stellar seed of the account registered on
  chain as `gateway`; used only to sign `use_call` transactions, and
- in-memory lease state, local per-lease counters and the pending quota batch.

The proxy is trusted to *account for usage honestly*. It is **not** trusted
with funds: it has no key that can move escrow (that requires the consumer's
`revoke` or the deterministic `settle`). A compromised proxy can over-serve,
under-report or burn quota, but it cannot withdraw the escrowed balance.

### 3. Soroban RPC (external, untrusted responses)

The proxy and CLI talk to a Soroban RPC endpoint over HTTPS
(`KEYLEASE_RPC_URL`, or the network default). The RPC returns simulated read
results and submits signed transactions. Nothing in the response is
cryptographically authenticated by the proxy, so the RPC is a trusted *path*
for correctness, not a trusted *authority*: it can lie, stall or censor within
the cache TTL. It cannot forge a transaction signature or spend escrow — the
contract checks authorization and the ledger is the source of truth at
settlement.

### 4. KeyLease contract (on-chain trust anchor)

`contracts/keylease-core` is the authority for service registration, lease
ownership, `calls_used`, lease state and escrow release. It enforces
`require_auth` on every state-changing entry point and holds escrow at its own
contract address. Its correctness (and the admin key) is the system's root of
trust; a bug or a compromised admin key is not mitigated by anything else.

### 5. SAC token (asset contract)

The escrow asset is a SEP-41 token whose address is fixed by `init` and has no
setter. Settlement and revocation transfer from the contract address with
`token::Client::transfer`. The contract does not inspect token internals beyond
the SEP-41 interface; the operator is responsible for initialising with the
intended asset (the native SAC in the shipped deployment).

### Upstream API (untrusted response source)

The upstream is only reached after verification succeeds. Its response status,
status message, headers and body are relayed to the client mostly as-is (hop-by-hop headers are
dropped, `set-cookie` is preserved, `x-keylease-*` is set by the proxy). The
proxy is not a content filter or a trust boundary for upstream data.

## Proxy verification cache and revocation latency

The proxy verifies the bearer token offline, then resolves lease state from Soroban RPC
through `LeaseVerifier` (`packages/proxy/src/verifier.ts`). Caching keeps the hot path
from issuing one RPC read per request, but it also defines the worst-case stale window
for revocation and quota changes.

### Cached outcomes and TTLs

| Outcome | Cache | Key | TTL | Stored value | Notes |
| --- | --- | --- | --- | --- | --- |
| Lease state found (`get_lease` success) | `cache` (`TtlCache<LeaseState>`) | `leaseId` or `serviceId:leaseId` when service binding is configured | `min(KEYLEASE_CACHE_TTL_MS, lease.expiresAt*1000 - now)` (default base 30s). Non-positive TTL is not cached. | `LeaseState` | A hit avoids RPC. The cache is LRU+TTL (`maxEntries`, default 1000) and is also invalidated when a local counter is evicted after quota flush. |
| Lease missing (`LeaseNotFoundError`) | `denialCache` (`TtlCache<true>`) | same as above | `min(KEYLEASE_CACHE_TTL_MS, 5000)` | sentinel `true` | Prevents unknown-lease RPC burn. The cached denial is rethrown as `lease_not_found` (403). |
| Token invalid/expired/future-iat/lifetime-too-long | none | n/a | n/a | n/a | Rejected before RPC/cache lookup. Future `iat` beyond skew is denied and never cached. |
| Lease inactive/expired/quota exhausted/service or consumer mismatch | none | n/a | n/a | n/a | These are computed from the resolved lease state (which may itself be cached) and current clock/counters. |
| RPC/transient verification error | none | n/a | n/a | n/a | Verifier fails closed with `verification_unavailable` (503) and does not cache transient errors. |

### Single-flight coalescing, cancellation, and error handling

- **Single-flight:** concurrent cache misses for the same key share one in-flight promise (`inFlight` map). Only the first miss increments `rpcCalls` and calls `provider.getLeaseState()`.
- **Success path:** on success the lease is stored in `cache` using the expiry-capped TTL, then the in-flight entry is removed in `finally`.
- **Missing lease:** `LeaseNotFoundError` is stored in `denialCache` (short TTL) and then rethrown; callers map it to `403 lease_not_found`.
- **Transient RPC errors:** non-`LeaseNotFoundError` failures mark the verifier as RPC-down for readiness, are **not** cached, the in-flight entry is removed in `finally`, and the error propagates. The request handler returns `503 verification_unavailable` with `Retry-After`.
- **Cancellation/abandonment:** there is no explicit abort signal for the RPC read. If callers stop awaiting, the shared in-flight promise still settles; its `finally` block still clears `inFlight`, so no stale lock remains. A resolved value may still populate cache; an error is not cached.

### Worst-case stale window after revocation

Revocation is observed only when the proxy resolves fresh lease state. After a lease is revoked on chain:

1. **Fresh read:** the next request sees `active=false` and is denied (`403 lease_inactive`).
2. **Cached state hit:** requests continue using cached `LeaseState` until the cache entry expires or is invalidated. Worst case is near `min(KEYLEASE_CACHE_TTL_MS, time until lease.expiresAt, remaining cache TTL)`. With the default 30s TTL, revocation can be enforced up to ~30 seconds late (plus RPC/read timing).
3. **Cached missing-lease denial:** a missing-lease denial can be stale for up to `min(KEYLEASE_CACHE_TTL_MS, 5000)` (default 5s).
4. **Local counters / multi-instance:** local call counters are process-local. A restarted or second proxy may admit calls until it sees on-chain `calls_used` from a fresh RPC read; on-chain quota commits are batched/asynchronous and therefore also eventually consistent.

The proxy is therefore **not** a hard real-time revocation barrier; it is a low-latency verifier with bounded staleness.

## Assets

| Asset | Where it lives | Who can affect it |
| --- | --- | --- |
| **Escrow funds** (`price_paid` per lease, held by the contract) | SAC balance of the contract address | Released only by `settle` (permissionless after expiry/exhaustion) or `revoke` (consumer auth); split deterministically between provider and consumer |
| **Quota accounting** (`calls_limit`, `calls_used`, `calls_committed` events) | Contract persistent storage, mirrored by the proxy's cache and local counters | Advanced on chain only by the `gateway` account; counted locally by each proxy instance |
| **Consumer keys and credentials** (Stellar secret seed, `kls1` token, `.keylease/sessions.json`) | Client machine / CI secret store; tokens travel in `Authorization` headers | The holder; the CLI writes the session store with mode `0600` but does not encrypt it |
| **Operator credentials** (`gateway` seed, `admin` key) | Proxy environment / deployment secret store | Their holders; a leaked gateway key can burn quota but not move escrow; a leaked admin key can rotate the gateway |
| **Service registry** (provider, `price_per_call`, `active`) | Contract persistent storage | Any funded account can (re)register a service id with its own auth via `register_service`; `set_service_active` is limited to the recorded provider |

## Contract storage layout and TTL strategy

The `DataKey` variants in `contracts/keylease-core/src/lib.rs` identify the
contract's stored records. Instance storage has one TTL shared by all its keys;
persistent storage tracks the TTL of each key independently.

| `DataKey` | Stored value | Storage | TTL bump | Writer entrypoints |
| --- | --- | --- | --- | --- |
| `Config` | `Config` (`admin`, `token`, `gateway`, `lease_count`, `paused`) | Instance | `bump_instance_ttl` via `load_config` and `store_config`; this extends the shared instance TTL | `init`, `set_gateway`, `set_paused`, `create_lease` |
| `PendingAdmin` | `Address` | Instance | `bump_instance_ttl`; reads follow `load_config`, and writes bump the shared instance TTL | `propose_admin` (set); `accept_admin` (remove) |
| `PendingGateway` | `Address` | Instance | `bump_instance_ttl`; reads follow `load_config`, and writes bump the shared instance TTL | `propose_gateway` (set); `accept_gateway` (remove) |
| `Service(String)` | `Service` | Persistent | `bump_persistent_ttl` on writes and successful `load_service` reads | `register_service`, `set_service_active`, `create_lease` |
| `Lease(u64)` | `Lease` | Persistent | `bump_persistent_ttl` on writes and successful `load_lease` reads | `create_lease`, `use_call`, `revoke`, `settle` (`revoke_expired_lease` and `settle_many` delegate to these writers) |
| `ConsumerLeases(Address)` | `u32` lease count | Persistent | `bump_persistent_ttl` when an existing count is read or when it is written | `create_lease` (append to the consumer index) |
| `ConsumerLease(Address, u32)` | `u64` lease id at that position | Persistent | `bump_persistent_ttl` on successful reads and writes | `create_lease` (append to the consumer index) |

### Why the TTL thresholds are 7 and 30 days

The contract estimates one ledger at about five seconds:
`DAY_IN_LEDGERS = 17,280` is therefore roughly one day. `MIN_TTL` is seven days
(120,960 ledgers), and `EXTEND_TO` is thirty days (518,400 ledgers).
`extend_ttl(MIN_TTL, EXTEND_TO)` renews an entry to the 30-day target only when
its remaining lifetime falls below the 7-day threshold. Calling it above that
threshold is a no-op, so frequently read records do not incur a TTL write on
every request.

Instance reads or writes extend the shared instance-storage lifetime. Persistent
records are renewed separately: reading a lease does not renew its service or
consumer-index entries. The contract bumps a persistent key after writing it
and after a successful read through its load helper (or index read). Records
that are not accessed before their TTL expires can still expire; the 30-day
target is a rolling retention window, not permanent storage.

### Storage compatibility risks

Storage keys and value types are part of the deployed contract state. Removing
or renaming a `DataKey` variant, changing its key arguments, or changing the
stored type can leave existing records unreachable or undecodable. This can
affect configuration and admin access, service and lease records, escrow
settlement, or consumer lease history. The `upgrade` entrypoint replaces code
without migrating storage: review every key and stored struct change, provide an
explicit migration when needed, and test the new wasm against representative
state from the previous version before upgrading.

## Attacker model

The threats below are the ones the implementation is designed around. For each
one: where it is enforced, and what remains.

### Token forgery

*Threat:* an attacker mints or edits a `kls1` token to ride someone else's
lease.

*Enforced:* `verifySessionToken` parses `kls1.<payload>.<signature>`, requires
a 64-byte ed25519 signature and verifies it over the exact transmitted payload
segment against the `consumer` public key in that payload. A payload claiming
another consumer must carry that consumer's signature, so forgery requires the
consumer's secret key. Version, structure, `iat`/`exp` and public-key validity
are checked before any RPC call.

*Not guaranteed:* the token payload is self-asserted. Verification only proves
"this consumer key signed this lease id and window". The binding between
`lease_id` and `consumer` comes from the on-chain lease, checked separately
(failure → `403 consumer_mismatch`). There is no revocation list: a token stays
valid until `exp` even if the lease is revoked — the lease check is what stops
it, bounded by the cache TTL.

### Unauthorized requests

*Threat:* a request without a valid credential reaches the upstream.

*Enforced:* every proxied route except `/healthz`, `/readyz` and optional
`/metrics` requires `Authorization: Bearer <token>`. Missing header → `401
missing_token`; wrong scheme → `401 invalid_token`; bad signature/malformed
token → `401 invalid_token`; expired token → `401 token_expired`. After the
offline check the proxy requires the lease to exist, be active, be unexpired,
belong to the token's consumer, and have calls remaining. Denials are returned
before the upstream is contacted.

*Not guaranteed:* the token is not scoped to a service or a path. Any allowed
token is forwarded to any path the proxy serves, and the proxy forwards the
request path unchanged. Per-service isolation is a deployment property: run a
proxy instance per upstream/service. `/healthz`, `/readyz` and `/metrics`
(when enabled) are intentionally unauthenticated.

### Quota bypass

*Threat:* serve more calls than the lease pays for, e.g. by running several
proxies or restarting one.

*Enforced:* two layers. Locally, `LeaseVerifier` refuses once
`max(calls_used, local_calls) >= calls_limit` and decrements
`x-keylease-calls-remaining` per served call. On chain, the gateway commits
batches with `use_call`, so `calls_used` is shared by every instance and is
what settlement is computed from. Without a gateway secret the proxy states
plainly that it enforces quota locally only.

*Not guaranteed:* the local counter and the batched sink are not atomic with
the on-chain value. Calls buffered between commits (default batch 50, flush
every 10 s) are not yet visible to other instances, so `N` concurrent proxies
can each serve up to the cached remaining count inside `KEYLEASE_CACHE_TTL_MS`
(30 s default). Pending counts live in memory: a crash loses them, and a
shutdown flush that cannot reach the RPC leaves them uncommitted. Commits are
at-least-once: an ambiguous failure requeues the count, which can double-count
and shift settlement toward the provider. `use_call` clamps at `calls_limit`
rather than rejecting, so an over-commit burns the rest of the lease instead of
erroring — a compromised gateway can deny service to a consumer, but cannot
move escrow.

### Escrow manipulation or unauthorized payout

*Threat:* pay a provider twice, drain more than `price_paid`, settle an active
lease, refund a revoked one, or redirect funds.

*Enforced:*

- `create_lease` requires the consumer's auth and pulls
  `calls × price_per_call` via the SAC token into the contract; `price_paid` is
  captured at creation, so later re-pricing cannot change an existing lease.
- `settle` is permissionless but only succeeds once the lease is expired or
  exhausted (`LeaseNotSettleable` otherwise), and only once
  (`AlreadySettled`) thanks to the `settled` flag.
- `settle` pays `price_paid × calls_used / calls_limit` to the recorded
  provider and `price_paid − payable` to the recorded consumer, then marks the
  lease inactive and settled. `revoke` does the same split for unused calls,
  requires the consumer, and also sets `settled`.
- `payable + refund` is always exactly `price_paid`; the contract never holds an
  admin or gateway path that transfers escrow, and `init` can run only once.
- Committing more calls cannot overflow (`saturating_add` + clamp).

*Not guaranteed:* integer division truncates, so the provider's pro-rata share
can be short by less than one token unit (the remainder goes to the consumer);
no rounding rule is promised beyond "the split sums to `price_paid`". Escrow
safety also depends on the token contract behaving like SEP-41 and on the
contract code itself being correct — neither is verified at runtime.

### Malicious or compromised clients

*Threat:* abuse the proxy or the chain with a legitimate credential.

*Enforced:* a client can only act inside its own lease: it cannot consume
another consumer's quota (`consumer_mismatch`), cannot commit quota (gateway
auth), cannot settle early, and cannot revoke another consumer's lease. Body
size (`KEYLEASE_MAX_BODY_BYTES`), concurrency (`KEYLEASE_MAX_INFLIGHT`, shed
with `503` before quota is charged), request timeouts and upgrade rejection
(`426` before verification) bound resource abuse. Client-supplied
`x-keylease-*` and `x-forwarded-*` headers are stripped and rebuilt.

*Not guaranteed:* a token is a bearer credential — anyone who obtains it can
spend the lease until `exp`, and a token is reusable (no nonce). A client can
deliberately exhaust its own lease or abandon requests; once verification
succeeds the call is charged even if the client disconnects. A client can call
any path on the configured upstream (see above).

### Untrusted or compromised upstream components

*Threat:* the upstream API is hostile or breached and attacks the proxy, the
client or the escrow.

*Enforced:* the upstream is never reached before verification, so it cannot
trigger quota consumption or token checks. Hop-by-hop headers and
`Transfer-Encoding`/`Content-Length` are not forwarded verbatim; the proxy
re-frames the body and the response. The upstream does not receive the bearer
token unless `KEYLEASE_FORWARD_AUTH=true`.

*Not guaranteed:* upstream response bodies are buffered and relayed as-is
(status, headers, body) and are not validated; a malicious upstream can return
arbitrary content, large bodies, or redirect clients. Upstream compromise
cannot move escrow, but it can influence what clients believe the paid service
returned.

### RPC and transaction risks

*Threat:* a malicious, stale or unavailable RPC endpoint causes wrong
authorization decisions, lost quota commits, or transaction replay.

*Enforced:* lease reads are simulations of `get_lease` (the ABI), not raw
storage reads, and contract errors are mapped to precise HTTP decisions
(`Error(Contract, #5)` → `403 lease_not_found`). Results are cached for at most
`KEYLEASE_CACHE_TTL_MS` and never past the lease's own expiry. If the RPC
cannot be reached, decisions fail closed with `503 verification_unavailable`
(and `Retry-After`), and pending quota commits retry with bounded exponential
backoff and jitter (5 attempts).

*Not guaranteed:* RPC responses are unauthenticated and can be stale or false;
within the cache TTL a lying RPC can cause an incorrect allow/deny. Fail-closed
behaviour protects quota, not availability. Ledger close time is what the
contract uses for expiry while the proxy compares against local wall clock, so
clock skew can allow a request slightly past on-chain expiry (or deny one
early); committed calls after expiry fail with `LeaseExpired` and are never
committed once the retry budget is exhausted, under-reporting usage near
expiry. A transaction
whose result is ambiguous is retried (at-least-once), which can double-count.
Transaction fees are paid by the gateway account.

## Why the controls are shaped this way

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
  `(v, lease_id, consumer, iat, exp)` and the signature is produced by the
  consumer's Stellar key. Forged or expired tokens never reach the RPC layer.
- **Reads go through simulation.** Lease state is read by simulating
  `get_lease` over Soroban RPC rather than poking at raw contract storage, so
  the proxy follows the contract's ABI instead of its storage layout, and
  contract errors (`Error(Contract, #5)`) map to precise HTTP decisions.
- **Long-lived entries are bumped.** Leases and services are persistent
  entries whose TTL is extended on every write **and** every read, so a lease
  does not disappear from state while it is still payable, even if it is only
  ever read (the proxy's `get_lease` path).

## Security control summary

| Control | Guarantees | Does not guarantee |
| --- | --- | --- |
| Offline ed25519 token verification | Tokens are unforgeable without the consumer key; malformed or expired tokens are rejected before RPC/upstream use | That the consumer owns the lease (chain check does), or single use (bearer, replayable until `exp`) |
| Simulated `get_lease` + short cache | Decisions follow the contract ABI; stale state is bounded by the TTL and lease expiry; contract errors map to stable HTTP codes | That the RPC answered truthfully or that state is current at the instant of the request |
| On-chain quota via `use_call` | Shared, settlement-relevant usage counter that a single restarted proxy cannot reset; gateway auth required | No overshoot inside the batch/cache window; no loss on crash; no double-count on ambiguous retries; no protection at all if `KEYLEASE_GATEWAY_SECRET` is unset |
| Contract authorization | `set_service_active` requires the recorded provider; only the consumer creates/revokes its lease; only the gateway commits calls; admin rotation is two-step | That a service id cannot be re-registered by another account (see below); that the admin or gateway key is uncompromised; that the contract has no bug |
| Escrow invariants | At most `price_paid` leaves escrow per lease, once, split between the recorded provider and consumer; no admin sweep | Exact pro-rata rounding to the smallest unit, nor the value of a non-SEP-41 or wrong token chosen at `init` |
| SAC settlement transfers | Funds move only from the contract to the provider/consumer recorded in the lease | Protection against a malicious token contract or a ledger-level failure during transfer |

## Known limitations

- Tokens are not bound to a service, path or call count; the lease's on-chain
  `calls_limit` is the only quota bound.
- Without `KEYLEASE_GATEWAY_SECRET`, quota is enforced only by the proxy
  instance that received the request, and `calls_used` never advances, so
  settlement pays the provider nothing for calls the proxy served.
- `set_service_active` gates new leases only: existing leases, and the proxy
  (which reads only lease state), keep working while a service is paused.
- `register_service` is an upsert keyed by the service id: any funded
  account can create, re-price or repoint a service name, including one that
  another account already registered. A lease stores `provider` and
  `price_paid` at creation, so existing escrow and payouts are unaffected, but
  consumers who acquire after such a takeover pay the new provider.
- Denial decisions, counters and the pending quota batch are in memory per
  process; there is no shared store between proxy instances.
- `/healthz`, `/readyz` and `/metrics` (when enabled) are unauthenticated.

## Related reading

- [README](../README.md) — quickstart, configuration and response reference.
- [SECURITY.md](../SECURITY.md) — reporting and scope.
- [`contracts/keylease-core`](../contracts/keylease-core/src/lib.rs) — contract
  entry points, errors and escrow logic.
- [`packages/proxy/src/verifier.ts`](../packages/proxy/src/verifier.ts) — token
  and lease verification decisions.
- [`packages/proxy/src/quota.ts`](../packages/proxy/src/quota.ts) — batched
  on-chain quota commits.
