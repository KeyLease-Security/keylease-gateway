# Contract error codes

Every failure the `keylease-core` contract raises on purpose is a variant of
its `Error` enum in
[`contracts/keylease-core/src/lib.rs`](../contracts/keylease-core/src/lib.rs).
The numeric codes are part of the contract ABI and are only ever appended, so a
code keeps its meaning across additive releases.

This page lists every code with its exact variant name, what it means, what
usually causes it, how to fix it, and what the CLI prints for it. For the
complete list of entry points that raise each code, see
[troubleshooting: contract errors](./troubleshooting.md#contract-errors-errorcontract-n).

## How an error reaches you

Soroban reports a contract error as `Error(Contract, #n)`. The CLI reads `n`
from a failed simulation or a failed transaction result and prints:

```text
error: keylease-core.<method> failed with Error(<n>): <message>
Next step: <next step>
```

`<message>` and `<next step>` come from `mapContractError` in
[`packages/cli/src/client/soroban.ts`](../packages/cli/src/client/soroban.ts)
and are quoted in the table below. Such an error exits with status `1`. With
`--json` it is printed to stderr as `{ "error": { "code": "internal_error", ... } }`,
and the message carries the same text. The few codes a command turns into its
own CLI error code are listed under [Mapped by the CLI](#mapped-by-the-cli).

## Codes

| Code | Variant | Meaning | Typical cause | Suggested fix |
| --- | --- | --- | --- | --- |
| 1 | `AlreadyInitialized` | `init` has already run on this contract | A deploy script ran `init` a second time | Nothing to fix on the contract; do not call `init` again |
| 2 | `NotInitialized` | The contract was deployed but `init` never ran | Wrong contract id, or a deployment that stopped before `init` | Check `KEYLEASE_CONTRACT_ID` / `--contract`; ask the operator to finish the deployment |
| 3 | `UnknownService` | No service with that id is registered | A typo in `--service`, or the wrong network or contract | Check `--service`, `--network` and `--contract`; the provider must call `register_service` first |
| 4 | `ServiceInactive` | The provider paused the service | `set_service_active(..., false)` | Ask the provider to re-enable it with `set_service_active(..., true)` |
| 5 | `LeaseNotFound` | No lease with that id exists | A wrong `--lease` id, or the wrong network or contract | Check `--lease` with `keylease status --lease <id>`; acquire a new lease |
| 6 | `LeaseInactive` | The lease was revoked or settled | Using a lease after `revoke` or `settle` | Acquire a new lease |
| 7 | `LeaseExpired` | The lease is past `expires_at` | Calling or extending a lease after it expired | Settle the old lease, then acquire a new one |
| 8 | `LeaseNotSettleable` | The lease cannot be settled yet | `settle` before the lease expired or ran out of calls | Wait for expiry or use up the calls, then settle |
| 9 | `AlreadySettled` | The escrow was already paid out | A second `settle` or `revoke`, or `extend_lease` on a settled lease | Nothing to pay out; acquire a new lease if you need one |
| 10 | `InvalidCalls` | The call count is not valid | A zero call count, a `use_call` count of zero, or `extend_lease` with both amounts zero or a call limit that would overflow | Pass a positive call count |
| 11 | `InvalidDuration` | The duration is not valid | A zero duration, or `extend_lease` pushing `expires_at` past its maximum | Pass a positive duration in seconds |
| 12 | `InvalidPrice` | The price per call is not valid | `register_service` with a zero or negative price | The provider must register the service with a positive price |
| 13 | `InvalidAmount` | The escrow amount is not valid | `price_per_call × calls` overflowed | Lower the call count |
| 14 | `Unauthorized` | The caller is not allowed to make this change | A provider changing a service it does not own, or `accept_admin` with no pending handover | Sign with the account that owns the service or role. A missing signature is a host auth error, not this code |
| 15 | `InvalidConsumer` | The consumer is the contract's own address | `create_lease` with the contract id as consumer | Pass a real Stellar account as the consumer |
| 16 | `BatchTooLarge` | Too many lease ids in one batch | `settle_many` with more than `MAX_SETTLE_BATCH` (50) ids | Split the ids into batches of at most 50 |
| 17 | `InvalidService` | The service id is not valid | Empty, longer than 64 bytes, or a byte outside `[A-Za-z0-9._-]` | Use 1–64 letters, digits, `.`, `_` or `-` |
| 18 | `SameAdminAndGateway` | The gateway is the admin address | `init` or `set_gateway` passed the admin's address as the gateway | Use a distinct gateway account |
| 19 | `Paused` | New leases are paused | The admin paused `create_lease` | Ask the admin to unpause, or wait until new leases are allowed |

## What the CLI prints

| Code | CLI message | CLI next step |
| --- | --- | --- |
| 1 | Contract initialization has already been performed | This error typically indicates a contract deployment issue. Contact the operator. |
| 2 | Contract has not been initialized | The contract may be misconfigured. Verify KEYLEASE_CONTRACT_ID and contact the operator. |
| 3 | Service was never registered | Check your --service name. The provider may need to register this service first. |
| 4 | Service is paused by its provider | The provider has temporarily disabled this service. Contact them to re-enable it. |
| 5 | Lease does not exist on chain | Check your --lease id. You may need to acquire a new lease with "keylease acquire". |
| 6 | Lease is inactive (revoked or already settled) | This lease has already been closed. Acquire a new lease to continue. |
| 7 | Lease has expired | Wait for settlement or contact the provider. Run "keylease settle" to finalize the lease. |
| 8 | Lease cannot be settled yet | Settlement is only possible once the lease expires or runs out of calls. Wait for expiry or exhaust the quota. |
| 9 | Escrow has already been paid out | This lease was already settled. The payout cannot be made twice. |
| 10 | Call count is invalid (must be positive) | Ensure --calls is a positive integer. |
| 11 | Duration is invalid (must be positive) | Ensure --duration is a positive integer in seconds. |
| 12 | Price per call is invalid (must be positive) | Contact the operator. The service has an invalid price configuration. |
| 13 | Payment amount is invalid | Ensure you have sufficient funds. Verify your account balance and try again. |
| 14 | Operation not authorized | You do not have permission for this operation. Check that you are using the correct account. |
| 15 | An unknown contract error occurred | Check the detailed error information below. If the problem persists, contact support. |
| 16 | An unknown contract error occurred | Check the detailed error information below. If the problem persists, contact support. |
| 17 | An unknown contract error occurred | Check the detailed error information below. If the problem persists, contact support. |
| 18 | An unknown contract error occurred | Check the detailed error information below. If the problem persists, contact support. |
| 19 | An unknown contract error occurred | Check the detailed error information below. If the problem persists, contact support. |

`mapContractError` has no entry for codes 15–19 yet, so the CLI prints its
generic message for them. Use the codes table above for those codes.

## Checked locally or reported by the contract

**Checked by the CLI before any RPC call.** The CLI rejects these flag values
itself with `invalid_option` (exit status `2`), so the matching contract error
does not come back through the CLI for them:

| Contract code | Local check |
| --- | --- |
| 10 `InvalidCalls` | `--calls` must be a positive integer, at most 1,000,000 |
| 11 `InvalidDuration` | `--duration` must be a positive integer, at most 31,536,000 seconds (365 days) |

**Reported by the contract.** Every other code reaches the CLI only from the
contract: from simulating the call (reads such as `status`, `quote` and
`acquire --dry-run`, and the simulation that runs before every transaction) or
from a transaction that failed on chain. Codes 10 and 11 still come from the
contract when it is called directly, for example `use_call` with a count of
zero or `extend_lease`, which has no CLI command yet.

### Mapped by the CLI

A few commands turn a contract code into their own CLI result:

| Code | Command | CLI result |
| --- | --- | --- |
| 5 | `status --lease`, and any command that reads a lease | `lease <id> was not found on chain` |
| 5 | `release` | `lease_not_found` error |
| 8 | `release` | `lease_not_expired` error: `lease <id> has not expired yet` |
| 9 | `settle` and `revoke` with several leases | That lease is reported as `already_settled` and the other leases still run |
| 14 | `release` | `auth_failure` error |

The CLI settles and revokes several leases one at a time, not through
`settle_many`, so it does not raise code 16.

### What the proxy does

The proxy reads leases with `get_lease`. Code 5 becomes `403 lease_not_found`.
Any other failure to read the lease fails closed with
`503 verification_unavailable`. Revoked, settled or expired leases are denied
from the lease's own fields (`403 lease_inactive` and `403 lease_expired`), not
from a contract error. A failed `use_call` quota commit is logged and retried;
the client never sees it. See [Responses](../README.md#responses) for every
proxy status.
