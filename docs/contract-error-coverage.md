# Contract error coverage

`every_entrypoint_error_has_its_stable_numeric_code` in
[`src/test.rs`](../contracts/keylease-core/src/test.rs) invokes the public
contract entrypoints with the smallest failing input below. Its macro asserts
both the typed error and the numeric discriminant. State setup uses funded
mock-auth consumer/provider accounts where required; host signature failures
are tested separately with auth mocks cleared. No typed variant is intentionally
unreachable; that decision is also recorded immediately above the Rust test.

| Code | Variant | Minimal failing call or prerequisite |
| --- | --- | --- |
| 1 | `AlreadyInitialized` | init twice |
| 2 | `NotInitialized` | get_config before init |
| 3 | `UnknownService` | get_service before registration |
| 4 | `ServiceInactive` | create_lease after set_service_active(false) |
| 5 | `LeaseNotFound` | get_lease(999) in a fresh instance |
| 6 | `LeaseInactive` | use_call after revoke |
| 7 | `LeaseExpired` | use_call at expires_at |
| 8 | `LeaseNotSettleable` | settle an active, unexhausted lease |
| 9 | `AlreadySettled` | settle twice after exhaustion |
| 10 | `InvalidCalls` | quote(service, 0) |
| 11 | `InvalidDuration` | create_lease with duration 0 |
| 12 | `InvalidPrice` | register_service with price 0 |
| 13 | `InvalidAmount` | quote 2 calls at i128::MAX price |
| 14 | `Unauthorized` | register an owned id with a different provider |
| 15 | `InvalidConsumer` | create_lease with contract address as consumer |
| 16 | `BatchTooLarge` | settle_many with 51 ids |
| 17 | `InvalidService` | register_service with empty id |
| 18 | `SameAdminAndGateway` | init with identical admin/gateway |
| 19 | `Paused` | create_lease after set_paused(true) |

Run the real contract and cross-language checks from the repository root:

```bash
pnpm contract:test
pnpm --filter @keylease/cli exec vitest run src/client/contract-error-coverage.test.ts
```

The TypeScript regression reads the Rust enum and this test's macro invocations,
then checks every name/value against `CONTRACT_ERROR_VARIANTS` and the CLI's
human messages. `Unauthorized` is not a replacement for `require_auth`: missing
signatures trap in the host and need not have a typed contract code.

## Deployment compatibility

Source version 0.4.0 appends 17–19 while retaining existing 1–16. Merged source
had referenced three absent variants and missing bounds, pause/index/event
helpers; those definitions are restored so it can compile and run its tests.
`BatchTooLarge` keeps code 16; earlier separate proposals using 16 for other
variants must not be deployed together with conflicting discriminants.

On 2026-12-18 the public testnet contract in `deployments.json`,
`CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC`,
used WASM SHA-256
`b8c0874e05e61a49e5ea2ac9961289946f14260cc036fb34930440c0bc1a30bd`
and exposed errors 1–14. Its existing acquire/get_lease/revoke ABI remains
usable by the quickstart; it does not prove the new 0.4.0 errors are deployed.
There is no redeployment in this change. Before releasing 0.4.0, maintainers
must deploy/test the new WASM, compare its spec, and confirm index compatibility:
`ServiceList` is a restored derived index and older deployments may need a
fresh deployment or explicit service re-registration/migration to populate it.
Do not assume historical services appear in a newly restored index.

For rollback, the stored admin can pause new leases and operators can stop
proxies or rotate the gateway. Pause leaves use_call, revoke and settle working
for existing escrow. Retain a compatible artifact and migration plan; do not
blindly downgrade a deployment with populated newer storage.
