/**
 * Provider-side service management commands for `keylease-core`.
 */
import type { Keypair } from '@stellar/stellar-sdk';
import { ContractCallError, SorobanClient, type ServiceState } from '../client/soroban.js';
import { CliError } from '../errors.js';
import type { CliIo } from '../index.js';
import type { Logger } from '../logger.js';
import { parseConsumerSecret, type TransactionArgs } from './lease.js';

export interface SetServiceActiveArgs extends TransactionArgs {
  service: string;
  active: boolean;
  secret: string;
  json: boolean;
}

export interface SetServiceActiveDeps {
  createClient?: (args: SetServiceActiveArgs) => Pick<SorobanClient, 'setServiceActive'>;
  /** `--verbose` diagnostics for the default Soroban client. */
  logger?: Logger;
}

function defaultClient(
  args: SetServiceActiveArgs,
  logger?: Logger,
): Pick<SorobanClient, 'setServiceActive'> {
  return SorobanClient.fromEnv(
    {
      KEYLEASE_NETWORK: args.network,
      KEYLEASE_RPC_URL: args.rpc,
      KEYLEASE_CONTRACT_ID: args.contract,
    },
    undefined,
    { fee: args.fee, timeout: args.timeout, logger },
  );
}

/**
 * Turns a failed `set_service_active` into operator guidance. Only the provider
 * that registered a service may change its active flag.
 */
export function describeSetServiceActiveError(error: unknown, service: string): string | null {
  if (error instanceof ContractCallError && error.code === 14) {
    return `the signer is not the provider of service "${service}" (Unauthorized); pass the provider account's --secret`;
  }
  const message = error instanceof Error ? error.message : String(error);
  const detail = error instanceof ContractCallError ? error.detail : '';
  if (
    /unauthori[sz]ed|require_auth|not authorized|auth(?:entication)?[ _-]?fail/i.test(
      `${message} ${detail}`,
    )
  ) {
    return `the signer is not the provider of service "${service}"; pass the provider account's --secret`;
  }
  return null;
}

function renderServiceState(state: ServiceState, io: CliIo, json: boolean): void {
  if (json) {
    io.out(
      JSON.stringify(
        {
          service: state.service,
          provider: state.provider,
          active: state.active,
          price_per_call: state.pricePerCall,
          ...(state.leaseCount === undefined ? {} : { lease_count: state.leaseCount }),
        },
        null,
        2,
      ),
    );
    return;
  }

  io.out(
    `Service "${state.service}" is now ${state.active ? 'active' : 'inactive (paused)'}`,
  );
  io.out(`  provider   : ${state.provider}`);
  io.out(`  price/call : ${state.pricePerCall}`);
  if (state.leaseCount !== undefined) io.out(`  leases     : ${state.leaseCount}`);
}

/**
 * `keylease set-service-active --service <id> --active true|false --secret <provider-seed>`
 *
 * Calls `set_service_active` on `keylease-core`. The provider account that
 * registered the service must sign the transaction.
 */
export async function setServiceActiveCommand(
  args: SetServiceActiveArgs,
  io: CliIo,
  deps: SetServiceActiveDeps = {},
): Promise<number> {
  const provider: Keypair = parseConsumerSecret(args.secret);
  const client = deps.createClient
    ? deps.createClient(args)
    : defaultClient(args, deps.logger);

  let state: ServiceState;
  try {
    state = await client.setServiceActive(provider, args.service, args.active);
  } catch (error) {
    if (error instanceof ContractCallError && error.code === 3) {
      throw new CliError(
        `service "${args.service}" is not registered on chain`,
        'service_not_found',
        1,
      );
    }
    const guidance = describeSetServiceActiveError(error, args.service);
    if (guidance !== null) throw new CliError(guidance, 'auth_failure', 1);
    throw error;
  }

  renderServiceState(state, io, args.json);
  return 0;
}
