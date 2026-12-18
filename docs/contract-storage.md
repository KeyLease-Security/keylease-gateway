# Contract storage layout and compatibility

This page describes the Soroban storage used by `keylease-core`. It is a
compatibility reference for changes and upgrades, not a substitute for testing
the exact candidate wasm against the deployed version. See the
[event schema](./contract-events.md) for emitted topics and payloads.

## Current layout

| Key or value | Storage | Stored value / purpose |
| --- | --- | --- |
| `DataKey::Config` | Instance | `Config`: admin, escrow token, gateway, lease counter and pause state |
| `DataKey::PendingAdmin` | Instance | Proposed administrator awaiting `accept_admin` |
| `DataKey::Service(service_id)` | Persistent | `Service`: provider, identifier, per-call price, active state and lease counter |
| `DataKey::ServiceList` | Persistent | `u32` count for the append-only service index |
| `DataKey::ServiceId(position)` | Persistent | Service id at a zero-based position in the service index |
| `DataKey::ServicePosition(service_id)` | Persistent | Reverse index from a service id to its position |
| `DataKey::Lease(lease_id)` | Persistent | `Lease`: service, provider, consumer, quota, expiry, state and escrow amount |
| `DataKey::ConsumerLeases(consumer)` | Persistent | `u32` count for the consumer's append-only lease index |
| `DataKey::ConsumerLease(consumer, position)` | Persistent | `u64` lease id at a zero-based index position |

`Config`, `Service` and `Lease` are contract-serialized structs. The consumer
index count and entries are separate persistent records so a lease can be
appended in constant work and read in bounded pages. The contract extends TTLs
for long-lived entries on writes and when relevant records are read; persistent
entries use a seven-day minimum threshold and are extended to 30 days.

The service index is append-only and uses forward and reverse persistent
records, so registration and page reads remain bounded independently of the
total number of services. Older contract versions did not maintain this index,
and Soroban storage does not provide key enumeration; after upgrading from
such a version, the list contains services registered or re-registered after
the upgrade. A fresh deployment records every registration.

## Compatibility rules

Treat every stored key and serialized value as an on-chain interface:

- Do not rename, reorder, remove, or repurpose existing `DataKey` variants.
  Add new variants after existing ones and preserve the meaning and encoding
  of existing keys.
- Do not reorder, rename, or change the type of fields in `Config`, `Service`,
  or `Lease`. Do not assume adding a field is backward-compatible: the new wasm
  must be able to read values written by the old wasm.
- Any incompatible layout change needs an explicit, tested migration in the
  upgrade path, or a fresh deployment with a documented user migration plan.
  Never ship a wasm that can no longer decode live leases or escrow state.
- Keep the `upgrade` entry point available in upgraded wasm. Otherwise the
  contract cannot be upgraded again.
- Apply the ABI version policy in [CONTRIBUTING.md](../CONTRIBUTING.md#contract-change-checklist):
  patch for internal fixes, minor for additive API changes, and major for
  breaking API or storage changes.

The existing contract upgrade behavior and deployed-version caveats are
described in the [README contract reference](../README.md#upgrades). The
security consequences of an upgrade are documented in
[SECURITY.md](../SECURITY.md#contract-upgrades).

## Testing an upgrade locally

Test upgrades against a local standalone Stellar/Soroban network before using
testnet or a live deployment:

1. Start a local network supported by the installed Stellar CLI, configure a
   `local` network alias, and create a funded local admin identity. Keep all
   identities and RPC endpoints local; do not use production credentials.
2. Build the current contract and deploy it locally. Initialize it, register a
   service, create a lease, and record the contract address, lease id, config,
   service, lease fields and escrow token balance as pre-upgrade assertions.
3. Build the candidate wasm from the change under review. Upload its wasm hash
   to the local network and invoke `upgrade` using the local admin identity.
4. Assert that the contract address and pre-existing config, service, lease,
   consumer index and escrow balance remain readable and unchanged except for
   intentional migration results. Check `version()` and the
   `contract_updated` event against the candidate artifact.
5. Exercise the normal lifecycle on the upgraded instance: create a lease,
   commit calls, then settle or revoke it. Include a negative authorization
   check for the upgrade entry point and any new/changed error variants.
6. Repeat the same compatibility and lifecycle checks on testnet using a
   reviewed candidate before announcing a release.

The contract's unit tests use Soroban's test environment and a real SAC test
instance; they are necessary but do not replace this local-network upgrade
rehearsal.
