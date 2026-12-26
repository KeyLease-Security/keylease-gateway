# Contract event schema

Events are part of the `keylease-core` client interface. Indexers and consumers
should match the topic tuple and payload for the event they process, and
should tolerate events added in later compatible versions. Current event
definitions are implemented in
[`contracts/keylease-core/src/lib.rs`](../contracts/keylease-core/src/lib.rs)
and covered by the contract tests.

| Event | Topics | Data payload | Meaning |
| --- | --- | --- | --- |
| `init` | `(init, admin)` | `timestamp` | Contract initialized |
| `gateway` | `(gateway, new_gateway)` | `timestamp` | Gateway account rotated |
| `admin_proposed` | `(admin_proposed, current_admin, pending_admin)` | `(schema_version, timestamp)` | Admin nomination proposed |
| `admin_changed` | `(admin_changed, new_admin)` | `(schema_version, timestamp)` | Admin handover accepted |
| `service_registered` | `(service_registered, provider)` | `(service_id, price_per_call)` | Service registered or re-priced |
| `lease_created` | `(lease_created, consumer, lease_id)` | `(service_id, calls_limit, price_paid)` | Lease created and funded |
| `calls_committed` | `(calls_committed, consumer, lease_id)` | `(calls_used, remaining)` | Gateway committed served calls |
| `lease_revoked` | `(lease_revoked, consumer, lease_id)` | `refund_amount` | Consumer revoked a lease |
| `lease_settled` | `(lease_settled, provider, lease_id)` | `(provider_payout, consumer_refund)` | Escrow settled |
| `contract_updated` | `(contract_updated, admin)` | `new_wasm_hash` | Contract wasm upgraded |
| `paused` / `unpaused` | `(event_name, admin)` | `paused` | New-lease pause state changed |

Topic values and payload fields are Soroban values: for example, ids and counts
are integers, addresses are `Address` values, and service ids are Soroban
strings. `contract_updated` is emitted by the typed `ContractUpdated` event;
its payload is the wasm hash. Do not infer a uniform schema-version field across
events: check the implementation and tests when changing an event's wire shape.

## Change checklist

- Keep existing topics and payload field order stable for additive changes.
- Add or update tests that assert the exact topics and data for every changed
  or new event.
- Document any intentional schema change here and apply the contract ABI
  version policy in the [contract change checklist](../CONTRIBUTING.md#contract-change-checklist).
- Do not emit secrets, bearer tokens, secret seeds or other credentials in
  events; events are observable by network participants.
