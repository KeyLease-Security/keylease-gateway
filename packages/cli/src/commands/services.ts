/**
 * `keylease services` — read the service registry of the configured
 * `keylease-core` contract.
 */
import { SorobanClient } from '../client/soroban.js';
import { CliError } from '../errors.js';
import type { CliIo } from '../index.js';
import type { Logger } from '../logger.js';
import type { NetworkArgs } from './lease.js';

/** Default page size of `keylease services`. */
export const DEFAULT_SERVICES_LIMIT = 50;
/** Largest page `list_services` returns; the contract clamps larger values. */
export const MAX_SERVICES_LIMIT = 50;

export interface ServicesArgs extends NetworkArgs {
  start: number;
  limit: number;
  json: boolean;
}

export type ServicesListClient = Pick<SorobanClient, 'listServices' | 'getService'>;

export interface ServicesDeps {
  createClient?: (args: ServicesArgs) => ServicesListClient;
  /** `--verbose` diagnostics for the default Soroban client. */
  logger?: Logger;
}

export interface ServiceRow {
  service: string;
  provider: string;
  active: boolean;
  price_per_call: number;
  lease_count?: number;
}

function defaultClient(args: ServicesArgs, logger?: Logger): ServicesListClient {
  return SorobanClient.fromEnv(
    {
      KEYLEASE_NETWORK: args.network,
      KEYLEASE_RPC_URL: args.rpc,
      KEYLEASE_CONTRACT_ID: args.contract,
    },
    undefined,
    { logger },
  );
}

function renderServiceTable(rows: ServiceRow[], io: CliIo): void {
  if (rows.length === 0) {
    io.out('(no services registered)');
    return;
  }
  const headers = ['SERVICE', 'PROVIDER', 'ACTIVE', 'PRICE/CALL'];
  const values = rows.map((row) => [
    row.service,
    row.provider,
    row.active ? 'yes' : 'no',
    String(row.price_per_call),
  ]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...values.map((row) => row[index]?.length ?? 0)),
  );
  const render = (cells: string[]) =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ').trimEnd();

  io.out(render(headers));
  for (const row of values) io.out(render(row));
}

/**
 * `keylease services [list] [--start <n>] [--limit <n>] [--json]`
 *
 * Calls `list_services(start, limit)` and then `get_service(id)` for each id in
 * the page so the table can show the active flag and the price per call.
 */
export async function servicesCommand(
  args: ServicesArgs,
  io: CliIo,
  deps: ServicesDeps = {},
): Promise<number> {
  if (!Number.isSafeInteger(args.start) || args.start < 0) {
    throw new CliError(
      `--start must be a non-negative integer, got ${args.start}`,
      'invalid_option',
    );
  }
  if (
    !Number.isSafeInteger(args.limit) ||
    args.limit <= 0 ||
    args.limit > MAX_SERVICES_LIMIT
  ) {
    throw new CliError(
      `--limit must be an integer from 1 to ${MAX_SERVICES_LIMIT}, got ${args.limit}`,
      'invalid_option',
    );
  }

  const client = deps.createClient ? deps.createClient(args) : defaultClient(args, deps.logger);
  const ids = await client.listServices(args.start, args.limit);
  const states = await Promise.all(ids.map((id) => client.getService(id)));
  const rows: ServiceRow[] = states.map((state) => ({
    service: state.service,
    provider: state.provider,
    active: state.active,
    price_per_call: state.pricePerCall,
    ...(state.leaseCount === undefined ? {} : { lease_count: state.leaseCount }),
  }));

  if (args.json) {
    io.out(JSON.stringify({ start: args.start, limit: args.limit, services: rows }, null, 2));
    return 0;
  }
  renderServiceTable(rows, io);
  return 0;
}
