/**
 * `keylease settle` and `keylease revoke` — the consumer side of the lease
 * lifecycle on `keylease-core`.
 *
 * Both entrypoints move real value out of the contract's escrow:
 *
 * * `settle` is permissionless and only succeeds once the lease expired or ran
 *   out of calls. The provider is paid for consumed calls, the consumer is
 *   refunded the remainder.
 * * `revoke` is consumer-authorised and returns the unused calls immediately.
 */
import { createInterface } from 'node:readline';
import type { Keypair } from '@stellar/stellar-sdk';
import { ContractCallError, LeaseNotFoundError, SorobanClient, type LeaseState } from '../client/soroban.js';
import { parseConsumerSecret, type NetworkArgs, type TransactionArgs } from './lease.js';
import type { CliIo } from '../index.js';
import type { Logger } from '../logger.js';
import { CliError } from '../errors.js';

export interface SettleArgs extends TransactionArgs {
  lease: string | string[];
  secret: string;
  json: boolean;
  /** Skip the interactive confirmation prompt. */
  yes?: boolean;
}

export interface RevokeArgs extends TransactionArgs {
  lease: string | string[];
  secret: string;
  json: boolean;
  /** Skip the interactive confirmation prompt. */
  yes?: boolean;
}

export interface UseCallArgs extends NetworkArgs {
  lease: string;
  count: number;
  secret: string;
  json: boolean;
}

export interface ReleaseArgs extends NetworkArgs {
  lease: string;
  secret: string;
  json: boolean;
}

export interface ConfirmRequest {
  action: 'settle' | 'revoke';
  leaseId: string;
  service: string | undefined;
}

export interface LifecycleConfirmationDeps {
  /** Whether stdin and stdout are TTYs (default: both `process.*.isTTY`). */
  isInteractive?: () => boolean;
  /** Reads the raw answer to a yes/no question; injected in tests. */
  ask?: (question: string) => Promise<string>;
  /** Resolves the service name shown in the prompt; injected in tests. */
  lookupService?: (leaseId: string) => Promise<string | undefined>;
}

export interface SettleDeps extends LifecycleConfirmationDeps {
  createClient?: (args: SettleArgs) => Pick<SorobanClient, 'settle'> &
    Partial<Pick<SorobanClient, 'getLeaseState'>>;
  readSecretFromStdin?: () => Promise<string>;
  /** `--verbose` diagnostics for the default Soroban client. */
  logger?: Logger;
}

export interface UseCallDeps {
  createClient?: (args: UseCallArgs) => Pick<SorobanClient, 'useCalls'>;
}

export interface RevokeDeps extends LifecycleConfirmationDeps {
  createClient?: (args: RevokeArgs) => Pick<SorobanClient, 'revoke'> &
    Partial<Pick<SorobanClient, 'getLeaseState'>>;
  readSecretFromStdin?: () => Promise<string>;
  /** `--verbose` diagnostics for the default Soroban client. */
  logger?: Logger;
}

export interface ReleaseDeps {
  createClient?: (args: ReleaseArgs) => Pick<SorobanClient, 'release'>;
}

function defaultClient(args: TransactionArgs, logger?: Logger): SorobanClient {
  return SorobanClient.fromEnv({
    KEYLEASE_NETWORK: args.network,
    KEYLEASE_RPC_URL: args.rpc,
    KEYLEASE_CONTRACT_ID: args.contract,
  }, undefined, { fee: args.fee, timeout: args.timeout, logger });
}

export function renderLeaseOutcome(
  action: 'settled' | 'revoked',
  lease: LeaseState,
  io: CliIo,
  json: boolean,
): void {
  if (json) {
    io.out(JSON.stringify({ action, ...lease }, null, 2));
    return;
  }
  const paidOut =
    lease.callsLimit === 0
      ? 0
      : Math.floor((lease.pricePaid * lease.callsUsed) / lease.callsLimit);
  const refunded = lease.pricePaid - paidOut;
  io.out(`Lease ${lease.leaseId} ${action}`);
  io.out(`  service     : ${lease.service}`);
  io.out(`  consumer    : ${lease.consumer}`);
  io.out(`  provider    : ${lease.provider}`);
  io.out(`  calls used  : ${lease.callsUsed}/${lease.callsLimit}`);
  io.out(`  paid out    : ${paidOut} (to provider)`);
  io.out(`  refunded    : ${refunded} (to consumer)`);
}

type LeaseResult =
  | { leaseId: string; status: 'settled'; lease: LeaseState }
  | { leaseId: string; status: 'revoked'; lease: LeaseState }
  | { leaseId: string; status: 'already_settled'; message: string }
  | { leaseId: string; status: 'cancelled' }
  | { leaseId: string; status: 'failed'; error: string };

function normalizeLeaseIds(leases: string | string[]): string[] {
  const values = Array.isArray(leases) ? leases : [leases];
  const ids = values.flatMap((value) => value.split(',').map((id) => id.trim()));
  if (ids.length === 0 || ids.some((id) => id.length === 0)) {
    throw new Error('--lease must contain at least one non-empty lease ID');
  }
  return [...new Set(ids)];
}

function payoutSplit(lease: LeaseState): { paidOut: number; refunded: number } {
  const paidOut =
    lease.callsLimit === 0
      ? 0
      : Math.floor((lease.pricePaid * lease.callsUsed) / lease.callsLimit);
  return { paidOut, refunded: lease.pricePaid - paidOut };
}

function renderBatchResults(results: LeaseResult[], io: CliIo, json: boolean): void {
  if (json) {
    io.out(JSON.stringify(results, null, 2));
    return;
  }

  const headers = ['LEASE ID', 'STATUS', 'PAID OUT', 'REFUNDED', 'DETAIL'];
  const rows = results.map((result) => {
    if (result.status === 'settled' || result.status === 'revoked') {
      const { paidOut, refunded } = payoutSplit(result.lease);
      return [result.leaseId, result.status, String(paidOut), String(refunded), result.lease.service];
    }
    if (result.status === 'already_settled') {
      return [result.leaseId, result.status, '-', '-', result.message];
    }
    if (result.status === 'cancelled') {
      return [result.leaseId, result.status, '-', '-', 'declined by user'];
    }
    return [result.leaseId, result.status, '-', '-', result.error];
  });
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index]?.length ?? 0)),
  );
  const render = (cells: string[]) =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ').trimEnd();

  io.out(render(headers));
  for (const row of rows) io.out(render(row));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultIsInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

async function defaultAsk(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await new Promise<string>((resolve) => rl.question(question, resolve));
  } finally {
    rl.close();
  }
}

/**
 * Asks before moving escrow. Scripted runs (`--yes`) and non-TTY invocations
 * proceed without a prompt; an interactive terminal must answer `y` or `yes`.
 */
export async function confirmLifecycleAction(
  request: ConfirmRequest,
  deps: LifecycleConfirmationDeps = {},
  lookupService: () => Promise<string | undefined> = async () => undefined,
): Promise<boolean> {
  const interactive = deps.isInteractive ? deps.isInteractive() : defaultIsInteractive();
  if (!interactive) return true;

  let service = request.service;
  if (service === undefined) {
    try {
      service = await lookupService();
    } catch {
      service = undefined;
    }
  }

  const verb = request.action === 'settle' ? 'Settle' : 'Revoke';
  const question = `${verb} lease ${request.leaseId} (service: ${service ?? 'unknown'})? [y/N] `;
  const answer = await (deps.ask ?? defaultAsk)(question);
  return /^(y|yes)$/i.test(answer.trim());
}

async function runLifecycleBatch(
  action: 'settled' | 'revoked',
  args: SettleArgs | RevokeArgs,
  leaseIds: string[],
  signer: Keypair,
  io: CliIo,
  invoke: (leaseId: string, signer: Keypair) => Promise<LeaseState>,
  deps: LifecycleConfirmationDeps,
  lookupService: (leaseId: string) => Promise<string | undefined>,
): Promise<number> {
  const results: LeaseResult[] = [];

  for (const leaseId of leaseIds) {
    if (args.yes !== true) {
      const approved = await confirmLifecycleAction(
        { action: action === 'settled' ? 'settle' : 'revoke', leaseId, service: undefined },
        deps,
        () => lookupService(leaseId),
      );
      if (!approved) {
        results.push({ leaseId, status: 'cancelled' });
        continue;
      }
    }

    try {
      const lease = await invoke(leaseId, signer);
      results.push({ leaseId, status: action, lease });
    } catch (error) {
      if (error instanceof ContractCallError && error.code === 9) {
        results.push({
          leaseId,
          status: 'already_settled',
          message: error.message,
        });
      } else {
        results.push({ leaseId, status: 'failed', error: errorText(error) });
      }
    }
  }

  renderBatchResults(results, io, args.json);
  return results.some((result) => result.status === 'failed') ? 1 : 0;
}

/**
 * Translates a failed `use_call` into operator guidance. Only the account the
 * contract was initialised with may commit calls, so an auth failure and the
 * contract's `Unauthorized` variant both deserve an explicit message.
 */
export function describeUseCallError(error: unknown, leaseId: string): string | null {
  if (error instanceof ContractCallError) {
    switch (error.code) {
      case 14:
        return 'the signer is not the registered gateway for this contract (Unauthorized); pass the gateway account\'s --secret';
      case 7:
        return `lease ${leaseId} has expired; calls can no longer be committed`;
      case 6:
        return `lease ${leaseId} is no longer active (revoked or settled)`;
      case 5:
        return `lease ${leaseId} was not found on chain`;
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  const detail = error instanceof ContractCallError ? error.detail : '';
  if (/unauthori[sz]ed|require_auth|not authorized|auth(?:entication)?[ _-]?fail/i.test(`${message} ${detail}`)) {
    return 'the signer is not the registered gateway for this contract; pass the gateway account\'s --secret';
  }
  return null;
}

/**
 * `keylease use-call --lease <id> --count <n> --secret <gateway-key>`
 *
 * Manually commits served calls on chain. This spends quota without serving a
 * call and is intended for reconciling after a proxy outage.
 */
export async function useCallCommand(
  args: UseCallArgs,
  io: CliIo,
  deps: UseCallDeps = {},
): Promise<number> {
  const gateway: Keypair = parseConsumerSecret(args.secret);
  const client = deps.createClient ? deps.createClient(args) : defaultClient(args);

  let lease: LeaseState;
  try {
    lease = await client.useCalls(args.lease, args.count, gateway);
  } catch (error) {
    const guidance = describeUseCallError(error, args.lease);
    if (guidance !== null) throw new Error(guidance);
    throw error;
  }

  if (args.json) {
    io.out(
      JSON.stringify(
        {
          lease_id: lease.leaseId,
          committed: args.count,
          calls_used: lease.callsUsed,
          calls_limit: lease.callsLimit,
          remaining_calls: Math.max(0, lease.callsLimit - lease.callsUsed),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  io.out(`Committed ${args.count} call${args.count === 1 ? '' : 's'} on lease ${lease.leaseId}`);
  io.out(`  service     : ${lease.service}`);
  io.out(`  calls used  : ${lease.callsUsed}/${lease.callsLimit}`);
  io.out(`  remaining   : ${Math.max(0, lease.callsLimit - lease.callsUsed)}`);
  return 0;
}

/** `keylease settle --lease <id>[,<id>...] --secret <key>` */
export async function settleCommand(
  args: SettleArgs,
  io: CliIo,
  deps: SettleDeps = {},
): Promise<number> {
  const leaseIds = normalizeLeaseIds(args.lease);
  const signer = parseConsumerSecret(args.secret);
  const client: Pick<SorobanClient, 'settle'> &
    Partial<Pick<SorobanClient, 'getLeaseState'>> = deps.createClient
    ? deps.createClient(args)
    : defaultClient(args, deps.logger);
  const lookupService = async (leaseId: string): Promise<string | undefined> => {
    if (deps.lookupService) return deps.lookupService(leaseId);
    if (!client.getLeaseState) return undefined;
    try {
      return (await client.getLeaseState(leaseId)).service;
    } catch {
      return undefined;
    }
  };
  return runLifecycleBatch(
    'settled',
    args,
    leaseIds,
    signer,
    io,
    (leaseId, signer) => client.settle(leaseId, signer),
    deps,
    lookupService,
  );
}

/** `keylease revoke --lease <id>[,<id>...] --secret <key>` */
export async function revokeCommand(
  args: RevokeArgs,
  io: CliIo,
  deps: RevokeDeps = {},
): Promise<number> {
  const leaseIds = normalizeLeaseIds(args.lease);
  const signer = parseConsumerSecret(args.secret);
  const client: Pick<SorobanClient, 'revoke'> &
    Partial<Pick<SorobanClient, 'getLeaseState'>> = deps.createClient
    ? deps.createClient(args)
    : defaultClient(args, deps.logger);
  const lookupService = async (leaseId: string): Promise<string | undefined> => {
    if (deps.lookupService) return deps.lookupService(leaseId);
    if (!client.getLeaseState) return undefined;
    try {
      return (await client.getLeaseState(leaseId)).service;
    } catch {
      return undefined;
    }
  };
  return runLifecycleBatch(
    'revoked',
    args,
    leaseIds,
    signer,
    io,
    (leaseId, signer) => client.revoke(leaseId, signer),
    deps,
    lookupService,
  );
}

/** `keylease release --lease <id> --secret <key>` */
export async function releaseCommand(
  args: ReleaseArgs,
  io: CliIo,
  deps: ReleaseDeps = {},
): Promise<number> {
  let signer: Keypair;
  try {
    signer = parseConsumerSecret(args.secret);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('auth failure: invalid consumer secret', 'auth_failure');
  }
  const client = deps.createClient ? deps.createClient(args) : defaultClient(args);
  try {
    const result = await client.release(args.lease, signer);
    if (args.json) {
      io.out(
        JSON.stringify(
          { leaseId: result.leaseId, refunded: result.refunded, txHash: result.txHash },
          null,
          2,
        ),
      );
      return 0;
    }
    io.out(`Lease ${result.leaseId} released`);
    io.out(`  refunded : ${result.refunded}`);
    io.out(`  txHash   : ${result.txHash}`);
    return 0;
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (
      error instanceof LeaseNotFoundError ||
      (error instanceof ContractCallError && error.code === 5)
    ) {
      throw new CliError(`lease ${args.lease} was not found on chain`, 'lease_not_found');
    }
    if (error instanceof ContractCallError) {
      if (error.code === 8) {
        throw new CliError(`lease ${args.lease} has not expired yet`, 'lease_not_expired');
      }
      if (error.code === 14) {
        throw new CliError(
          'auth failure: consumer signature did not match lease consumer',
          'auth_failure',
        );
      }
    }
    const msg = error instanceof Error ? error.message : String(error);
    if (
      msg.includes('not expired') ||
      msg.includes('LeaseNotSettleable') ||
      msg.includes('Error(8)')
    ) {
      throw new CliError(`lease ${args.lease} has not expired yet`, 'lease_not_expired');
    }
    if (msg.includes('not found') || msg.includes('Error(5)')) {
      throw new CliError(`lease ${args.lease} was not found on chain`, 'lease_not_found');
    }
    if (msg.includes('auth') || msg.includes('unauthorized') || msg.includes('Error(14)')) {
      throw new CliError('auth failure: consumer authorization failed', 'auth_failure');
    }
    throw error;
  }
}
