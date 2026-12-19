import type { Keypair } from '@stellar/stellar-sdk';
import {
  Account,
  type Transaction,
  Address,
  BASE_FEE,
  Contract,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { elapsedMs, noopLogger, redactUrl, type Logger } from '../logger.js';

/**
 * Client for the `keylease-core` Soroban contract that lives in
 * [`contracts/keylease-core`](../../../contracts/keylease-core/src/lib.rs).
 *
 * The interface is deliberately narrow ({@link SorobanRpc}) so unit tests can
 * substitute a fake RPC layer without touching the network.
 *
 * ## Contract schema
 *
 * ```text
 * init(admin, token, gateway)
 * register_service(provider, service, price_per_call) -> Service
 * quote(service, calls)                              -> i128
 * create_lease(consumer, service, calls, duration)   -> u64   (pulls escrow)
 * use_call(lease_id, count)                          -> Lease (gateway only)
 * revoke(lease_id)                                   -> Lease (consumer only)
 * settle(lease_id)                                   -> Lease (permissionless)
 * get_lease(lease_id) -> Lease
 * get_service(service) -> Service
 * remaining_calls(lease_id) -> u32
 * ```
 *
 * Leases are prepaid: `create_lease` transfers `calls * price_per_call` of the
 * configured SAC token from the consumer into contract escrow. Settlement pays
 * the provider for consumed calls and refunds the remainder.
 */
export const KEYLEASE_CORE_CONTRACT = 'keylease-core';

/** Transaction polling defaults for contract invocations. */
const DEFAULT_TX_POLL_ATTEMPTS = 30;
const DEFAULT_TX_POLL_INTERVAL_MS = 1_000;
const DEFAULT_TX_TIMEOUT_SECONDS = 60;

/**
 * Simulation-only source account. Read calls do not require a funded account,
 * and reusing a constant keeps `get_lease` free of `getAccount` round trips.
 */
const SIMULATION_SOURCE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32));

export interface NetworkConfig {
  name: string;
  rpcUrl: string;
  networkPassphrase: string;
}

export const NETWORKS: Record<string, NetworkConfig> = {
  testnet: {
    name: 'testnet',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: 'Test SDF Network ; September 2015',
  },
  mainnet: {
    name: 'mainnet',
    rpcUrl: 'https://mainnet.sorobanrpc.com',
    networkPassphrase: 'Public Global Stellar Network ; September 2015',
  },
  local: {
    name: 'local',
    rpcUrl: 'http://localhost:8000/soroban/rpc',
    networkPassphrase: 'Standalone Network ; February 2017',
  },
};

/** On-chain view of a lease, as returned by `keylease-core`. */
export interface LeaseState {
  /** Decimal string of the contract's `u64` lease id. */
  leaseId: string;
  service: string;
  provider: string;
  consumer: string;
  callsLimit: number;
  callsUsed: number;
  /** Lease expiry in unix seconds. */
  expiresAt: number;
  active: boolean;
  /** True once the escrow was paid out (settled or revoked). */
  settled: boolean;
  /** Escrowed amount in token smallest units (stroops for the native SAC). */
  pricePaid: number;
}

/** On-chain view of a registered service. */
export interface ServiceState {
  service: string;
  provider: string;
  pricePerCall: number;
  active: boolean;
  leaseCount?: number;
}

const MIN_SERVICE_ID_LENGTH = 1;
const MAX_SERVICE_ID_LENGTH = 64;
const SERVICE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * Validates a service id locally with the same rules as the contract:
 * 1-64 ASCII characters from letters, digits, `-`, `_` and `.`; no whitespace
 * (including whitespace-only, leading or trailing whitespace). Values are
 * never trimmed.
 */
export function validateServiceId(service: string): void {
  if (service.length === 0) {
    throw new SorobanError('service id must not be empty');
  }
  if (
    service.length < MIN_SERVICE_ID_LENGTH ||
    service.length > MAX_SERVICE_ID_LENGTH ||
    !SERVICE_ID_PATTERN.test(service)
  ) {
    throw new SorobanError(
      'service id must be 1-64 characters of ASCII letters, digits, "-", "_" or "." with no whitespace',
    );
  }
}

export interface CreateLeaseParams {
  service: string;
  calls: number;
  duration: number;
  /** Keypair that pays for and owns the lease; also signs the session token. */
  consumer: Keypair;
}

export interface CreateLeaseResult {
  /** Decimal string of the on-chain lease id. */
  leaseId: string;
  txHash: string;
}

/**
 * The subset of `rpc.Server` this client relies on. `rpc.Server` satisfies it
 * structurally, and tests can supply any object with the same shape.
 */
export interface SorobanRpc {
  getAccount(address: string): Promise<Account>;
  prepareTransaction(tx: Transaction): Promise<Transaction>;
  sendTransaction(tx: Transaction): Promise<rpc.Api.SendTransactionResponse>;
  getTransaction(hash: string): Promise<rpc.Api.GetTransactionResponse>;
  simulateTransaction(tx: Transaction): Promise<rpc.Api.SimulateTransactionResponse>;
}

export class SorobanError extends Error {
  override readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'SorobanError';
    this.cause = cause;
  }
}

export class LeaseNotFoundError extends SorobanError {
  readonly leaseId: string;

  constructor(leaseId: string) {
    super(`lease ${leaseId} was not found on chain`);
    this.name = 'LeaseNotFoundError';
    this.leaseId = leaseId;
  }
}

/**
 * Thrown when a user interrupts a transaction wait with SIGINT. Carries the
 * transaction hash so the caller can report it and let the user check an
 * explorer without knowing whether the transaction was submitted.
 */
export class TransactionInterruptedError extends SorobanError {
  readonly hash: string;

  constructor(hash: string) {
    super(`transaction ${hash} was interrupted by SIGINT`);
    this.name = 'TransactionInterruptedError';
    this.hash = hash;
  }
}

/** Raised when the contract itself traps with one of its `Error` variants. */
export class ContractCallError extends SorobanError {
  readonly code: number | null;
  readonly method: string;
  /** Raw error detail from the contract for machine-readable output (--json). */
  readonly detail: string;

  constructor(method: string, code: number | null, detail: string) {
    const errorInfo = mapContractError(code);
    const codeStr = code === null ? 'unknown' : String(code);
    const message =
      `keylease-core.${method} failed with Error(${codeStr}): ${errorInfo.message}\n` +
      `Next step: ${errorInfo.nextStep}`;
    super(message);
    this.name = 'ContractCallError';
    this.method = method;
    this.code = code;
    this.detail = detail;
  }
}

export interface SorobanClientOptions {
  server: SorobanRpc;
  contractId: string;
  networkPassphrase: string;
  /** Transaction inclusion fee in stroops. Defaults to the SDK base fee. */
  fee?: number;
  /** Envelope timeout in seconds. Defaults to 60 seconds. */
  timeout?: number;
  txPollAttempts?: number;
  txPollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Receives `--verbose` diagnostics (RPC methods, attempts, durations). Default: silent. */
  logger?: Logger;
}

export interface ClientEnv {
  KEYLEASE_NETWORK?: string | undefined;
  KEYLEASE_RPC_URL?: string | undefined;
  KEYLEASE_CONTRACT_ID?: string | undefined;
  KEYLEASE_CONTRACT?: string | undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sleeps for `ms` milliseconds, but resolves early with `'interrupted'` if the
 * `interrupt` promise resolves first (e.g. a SIGINT was received). The
 * underlying timer is always cleared, even when the sleep is interrupted.
 */
async function interruptibleSleep(
  ms: number,
  interrupt: Promise<void>,
): Promise<'slept' | 'interrupted'> {
  let timer: NodeJS.Timeout | undefined;
  const slept = new Promise<'slept'>((resolve) => {
    timer = setTimeout(() => resolve('slept'), ms);
  });
  const outcome = await Promise.race([
    slept,
    interrupt.then(() => 'interrupted' as const),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

function requireFiniteNumber(value: unknown, field: string): number {
  let result: number;
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new SorobanError(`lease field ${field} overflows a safe integer: ${value.toString()}`);
    }
    result = Number(value);
  } else if (typeof value === 'number') {
    result = value;
  } else {
    throw new SorobanError(`lease field ${field} has unexpected type ${typeof value}`);
  }
  if (!Number.isFinite(result)) {
    throw new SorobanError(`lease field ${field} is not finite`);
  }
  return result;
}

function requireAddress(value: unknown, field: string): string {
  if (typeof value !== 'string' || !StrKey.isValidEd25519PublicKey(value)) {
    throw new SorobanError(`lease field ${field} must be a Stellar account address`);
  }
  return value;
}

/** Parses the contract's `Lease` struct into a {@link LeaseState}. */
export function parseLeaseState(value: xdr.ScVal, leaseId: string): LeaseState {
  if (value.type !== 'scvMap') {
    throw new SorobanError(`lease ${leaseId}: expected scvMap, got ${value.type}`);
  }
  const raw = scValToNative(value) as Record<string, unknown>;
  const service = raw['service'];
  if (typeof service !== 'string') {
    throw new SorobanError(`lease ${leaseId}: field "service" must be a string`);
  }

  return {
    leaseId,
    service,
    provider: requireAddress(raw['provider'], 'provider'),
    consumer: requireAddress(raw['consumer'], 'consumer'),
    callsLimit: requireFiniteNumber(raw['calls_limit'], 'calls_limit'),
    callsUsed: requireFiniteNumber(raw['calls_used'], 'calls_used'),
    expiresAt: requireFiniteNumber(raw['expires_at'], 'expires_at'),
    active: Boolean(raw['active']),
    settled: raw['settled'] === undefined ? false : Boolean(raw['settled']),
    pricePaid: raw['price_paid'] === undefined ? 0 : requireFiniteNumber(raw['price_paid'], 'price_paid'),
  };
}

/** Parses the contract's `Service` struct into a {@link ServiceState}. */
export function parseServiceState(value: xdr.ScVal): ServiceState {
  const raw = scValToNative(value) as Record<string, unknown>;
  const service = raw['service'];
  if (typeof service !== 'string') {
    throw new SorobanError('service field "service" must be a string');
  }
  const rawCount = raw['lease_count'];
  const leaseCount = typeof rawCount === 'number' || typeof rawCount === 'bigint' ? Number(rawCount) : 0;
  return {
    service,
    provider: requireAddress(raw['provider'], 'provider'),
    pricePerCall: requireFiniteNumber(raw['price_per_call'], 'price_per_call'),
    active: Boolean(raw['active']),
    leaseCount,
  };
}

/** Serialises a {@link LeaseState} back into the contract's struct layout. */
export function encodeLeaseState(state: LeaseState): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('id'),
      val: nativeToScVal(BigInt(state.leaseId), { type: 'u64' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('service'),
      val: nativeToScVal(state.service, { type: 'string' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('provider'),
      val: nativeToScVal(Address.fromString(state.provider), { type: 'address' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('consumer'),
      val: nativeToScVal(Address.fromString(state.consumer), { type: 'address' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('calls_limit'),
      val: nativeToScVal(state.callsLimit, { type: 'u32' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('calls_used'),
      val: nativeToScVal(state.callsUsed, { type: 'u32' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('expires_at'),
      val: nativeToScVal(BigInt(state.expiresAt), { type: 'u64' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('active'),
      val: nativeToScVal(state.active, { type: 'bool' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('settled'),
      val: nativeToScVal(state.settled, { type: 'bool' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('price_paid'),
      val: nativeToScVal(BigInt(state.pricePaid), { type: 'i128' }),
    }),
  ]);
}

/** Validates the canonical decimal `u64` lease id used on chain and in bearer tokens.
 *  Requires the canonical form: 0, or [1-9] followed by optional digits.
 *  Rejects leading zeros (e.g., 00, 007) to avoid lease id collisions in comparisons and logs.
 */
export function parseLeaseId(leaseId: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(leaseId)) {
    throw new SorobanError(`lease id "${leaseId}" must be in canonical decimal form (0 or [1-9][0-9]*)`);
  }
  const value = BigInt(leaseId);
  if (value > 0xffff_ffff_ffff_ffffn) {
    throw new SorobanError(`lease id "${leaseId}" is out of the u64 range`);
  }
  return value;
}

function contractErrorCode(detail: string): number | null {
  const match = /Error\(Contract, #(\d+)\)/.exec(detail);
  return match?.[1] === undefined ? null : Number(match[1]);
}

/**
 * Maps contract error codes to human-readable messages with actionable next steps.
 * See: https://github.com/KeyLease-Security/keylease-gateway/blob/main/docs/contract-errors.md
 */
export interface ErrorMessage {
  /** Human-readable error summary. */
  message: string;
  /** Suggested next step or resolution. */
  nextStep: string;
}

export function mapContractError(code: number | null): ErrorMessage {
  switch (code) {
    case 1:
      return {
        message: 'Contract initialization has already been performed',
        nextStep: 'This error typically indicates a contract deployment issue. Contact the operator.',
      };
    case 2:
      return {
        message: 'Contract has not been initialized',
        nextStep: 'The contract may be misconfigured. Verify KEYLEASE_CONTRACT_ID and contact the operator.',
      };
    case 3:
      return {
        message: 'Service was never registered',
        nextStep: 'Check your --service name. The provider may need to register this service first.',
      };
    case 4:
      return {
        message: 'Service is paused by its provider',
        nextStep: 'The provider has temporarily disabled this service. Contact them to re-enable it.',
      };
    case 5:
      return {
        message: 'Lease does not exist on chain',
        nextStep: 'Check your --lease id. You may need to acquire a new lease with "keylease acquire".',
      };
    case 6:
      return {
        message: 'Lease is inactive (revoked or already settled)',
        nextStep: 'This lease has already been closed. Acquire a new lease to continue.',
      };
    case 7:
      return {
        message: 'Lease has expired',
        nextStep: 'Wait for settlement or contact the provider. Run "keylease settle" to finalize the lease.',
      };
    case 8:
      return {
        message: 'Lease cannot be settled yet',
        nextStep: 'Settlement is only possible once the lease expires or runs out of calls. Wait for expiry or exhaust the quota.',
      };
    case 9:
      return {
        message: 'Escrow has already been paid out',
        nextStep: 'This lease was already settled. The payout cannot be made twice.',
      };
    case 10:
      return {
        message: 'Call count is invalid (must be positive)',
        nextStep: 'Ensure --calls is a positive integer.',
      };
    case 11:
      return {
        message: 'Duration is invalid (must be positive)',
        nextStep: 'Ensure --duration is a positive integer in seconds.',
      };
    case 12:
      return {
        message: 'Price per call is invalid (must be positive)',
        nextStep: 'Contact the operator. The service has an invalid price configuration.',
      };
    case 13:
      return {
        message: 'Payment amount is invalid',
        nextStep: 'Ensure you have sufficient funds. Verify your account balance and try again.',
      };
    case 14:
      return {
        message: 'Operation not authorized',
        nextStep: 'You do not have permission for this operation. Check that you are using the correct account.',
      };
    default:
      return {
        message: 'An unknown contract error occurred',
        nextStep: 'Check the detailed error information below. If the problem persists, contact support.',
      };
  }
}

/**
 * Determines if an error is a transient RPC failure that should be retried.
 * Retries on:
 * - 429 (Too Many Requests)
 * - 5xx errors (server errors)
 * - Timeout errors
 * Never retries on contract errors or other client errors.
 */
function isTransientError(error: unknown): boolean {
  // Network timeout errors
  if (error instanceof Error) {
    const message = error.message.toLowerCase();
    if (message.includes('timeout') || message.includes('econnrefused') || message.includes('enotfound')) {
      return true;
    }
  }

  // HTTP error responses
  if (typeof error === 'object' && error !== null) {
    const err = error as Record<string, unknown>;
    const status = err.status as unknown;
    if (typeof status === 'number') {
      // 429 Too Many Requests
      if (status === 429) {
        return true;
      }
      // 5xx Server Errors
      if (status >= 500 && status < 600) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Extracts the Retry-After value from a response in seconds.
 * Handles both seconds (numeric) and HTTP-date formats.
 */
function getRetryAfterSeconds(error: unknown): number | null {
  if (typeof error === 'object' && error !== null) {
    const err = error as Record<string, unknown>;
    const retryAfter = err.retryAfter as unknown;

    if (typeof retryAfter === 'number') {
      // Already in seconds
      return retryAfter;
    }
    if (typeof retryAfter === 'string') {
      // Try parsing as a number (seconds)
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds) && seconds > 0) {
        return seconds;
      }
      // Try parsing as HTTP-date (we'll do simple check; full parsing is complex)
      try {
        const date = new Date(retryAfter);
        if (!isNaN(date.getTime())) {
          const delayMs = date.getTime() - Date.now();
          if (delayMs > 0) {
            return Math.ceil(delayMs / 1000);
          }
        }
      } catch {
        // Ignore parse errors
      }
    }
  }

  return null;
}

/**
 * Configuration for retry behavior with exponential backoff.
 */
interface RetryConfig {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  backoffMultiplier: number;
}

const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxAttempts: 5,
  initialDelayMs: 100,
  maxDelayMs: 10_000,
  backoffMultiplier: 2,
};

/**
 * Executes an async operation with exponential backoff retry on transient errors.
 * - Retries only on 429, 5xx, and timeout errors
 * - Never retries on contract errors or other application errors
 * - Respects Retry-After header when present
 * - Caps total attempts by maxAttempts
 *
 * @param operation The async operation to retry
 * @param sleep Function to sleep between retries (injected for testing)
 * @param config Retry configuration
 * @returns The result of the operation
 * @throws The last error if all retries are exhausted or a non-transient error occurs
 */
async function withRetry<T>(
  operation: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  config: Partial<RetryConfig> = {},
): Promise<T> {
  const finalConfig = { ...DEFAULT_RETRY_CONFIG, ...config };
  let lastError: unknown;

  for (let attempt = 0; attempt < finalConfig.maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      // Never retry on non-transient errors (including ContractCallError)
      if (!isTransientError(error)) {
        throw error;
      }

      // Don't sleep after the last failed attempt
      if (attempt === finalConfig.maxAttempts - 1) {
        throw error;
      }

      lastError = error;

      // Calculate delay: check for Retry-After first, then use exponential backoff
      let delayMs = finalConfig.initialDelayMs * Math.pow(finalConfig.backoffMultiplier, attempt);
      delayMs = Math.min(delayMs, finalConfig.maxDelayMs);

      const retryAfterSeconds = getRetryAfterSeconds(error);
      if (retryAfterSeconds !== null) {
        delayMs = Math.min(retryAfterSeconds * 1000, finalConfig.maxDelayMs);
      }

      await sleep(delayMs);
    }
  }

  throw lastError ?? new SorobanError('retry exhausted');
}

export class SorobanClient {
  private readonly server: SorobanRpc;
  private readonly contractId: string;
  private readonly networkPassphrase: string;
  private readonly fee: string;
  private readonly timeout: number;
  private readonly txPollAttempts: number;
  private readonly txPollIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: Logger;

  constructor(options: SorobanClientOptions) {
    if (options.fee !== undefined && (!Number.isSafeInteger(options.fee) || options.fee <= 0)) {
      throw new SorobanError(`transaction fee must be a positive safe integer in stroops, got ${options.fee}`);
    }
    if (
      options.timeout !== undefined &&
      (!Number.isSafeInteger(options.timeout) || options.timeout <= 0)
    ) {
      throw new SorobanError(`transaction timeout must be a positive safe integer in seconds, got ${options.timeout}`);
    }
    this.server = options.server;
    this.contractId = options.contractId;
    this.networkPassphrase = options.networkPassphrase;
    this.fee = options.fee === undefined ? BASE_FEE : String(options.fee);
    this.timeout = options.timeout ?? DEFAULT_TX_TIMEOUT_SECONDS;
    this.txPollAttempts = options.txPollAttempts ?? DEFAULT_TX_POLL_ATTEMPTS;
    this.txPollIntervalMs = options.txPollIntervalMs ?? DEFAULT_TX_POLL_INTERVAL_MS;
    this.sleep = options.sleep ?? defaultSleep;
    this.logger = options.logger ?? noopLogger;
  }

  /**
   * Builds a client from environment configuration:
   * `KEYLEASE_NETWORK` (testnet|mainnet|local), `KEYLEASE_RPC_URL`,
   * `KEYLEASE_CONTRACT_ID`.
   */
  static fromEnv(
    env: ClientEnv = process.env,
    serverFactory: (url: string) => SorobanRpc = createRpcServer,
    transactionOptions: Pick<SorobanClientOptions, 'fee' | 'timeout' | 'logger'> = {},
  ): SorobanClient {
    const networkName = env.KEYLEASE_NETWORK ?? 'testnet';
    const network = NETWORKS[networkName];
    if (!network) {
      throw new SorobanError(
        `unknown KEYLEASE_NETWORK "${networkName}" (expected one of: ${Object.keys(NETWORKS).join(', ')})`,
      );
    }
    const rpcUrl = env.KEYLEASE_RPC_URL ?? network.rpcUrl;
    if (rpcUrl.trim().length === 0) {
      throw new SorobanError('KEYLEASE_RPC_URL is not set: provide a valid Soroban RPC URL');
    }
    const contractVar =
      env.KEYLEASE_CONTRACT_ID !== undefined ? 'KEYLEASE_CONTRACT_ID' : 'KEYLEASE_CONTRACT';
    const contractId = env.KEYLEASE_CONTRACT_ID ?? env.KEYLEASE_CONTRACT;
    if (!contractId) {
      throw new SorobanError(
        'KEYLEASE_CONTRACT_ID is not set: deploy keylease-core and point this variable at its contract id',
      );
    }
    if (!StrKey.isValidContract(contractId)) {
      throw new SorobanError(`${contractVar} "${contractId}" is not a valid contract address`);
    }

    transactionOptions.logger?.debug(
      `soroban: network=${networkName} rpc=${redactUrl(rpcUrl)} contract=${contractId}`,
    );
    return new SorobanClient({
      server: serverFactory(rpcUrl),
      contractId,
      networkPassphrase: network.networkPassphrase,
      ...transactionOptions,
    });
  }

  /** Runs one RPC request, logging its method name, outcome and duration. */
  private async timed<T>(label: string, request: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      const result = await request();
      this.logger.debug(`rpc ${label} ok in ${elapsedMs(start)}ms`);
      return result;
    } catch (error) {
      this.logger.debug(`rpc ${label} failed in ${elapsedMs(start)}ms`);
      throw error;
    }
  }

  /**
   * Prepays a lease: transfers `calls * price_per_call` from the consumer into
   * contract escrow and waits for the transaction to be included.
   */
  async createLease(params: CreateLeaseParams): Promise<CreateLeaseResult> {
    validateLeaseParams(params);

    const { txHash, returnValue } = await this.invoke({
      signer: params.consumer,
      method: 'create_lease',
      args: [
        nativeToScVal(Address.fromString(params.consumer.publicKey()), { type: 'address' }),
        nativeToScVal(params.service, { type: 'string' }),
        nativeToScVal(params.calls, { type: 'u32' }),
        nativeToScVal(BigInt(params.duration), { type: 'u64' }),
      ],
    });

    if (returnValue === undefined || returnValue.type !== 'scvU64') {
      throw new SorobanError('create_lease succeeded but returned no lease id');
    }
    return { leaseId: String(scValToNative(returnValue)), txHash };
  }

  /** Commits served calls on chain. Only the registered gateway can do this. */
  async useCalls(leaseId: string, count: number, gateway: Keypair): Promise<LeaseState> {
    if (!Number.isInteger(count) || count <= 0) {
      throw new SorobanError(`call count must be a positive integer, got ${count}`);
    }
    const id = parseLeaseId(leaseId);
    const { returnValue } = await this.invoke({
      signer: gateway,
      method: 'use_call',
      args: [nativeToScVal(id, { type: 'u64' }), nativeToScVal(count, { type: 'u32' })],
    });
    if (!returnValue) throw new SorobanError('use_call returned no lease');
    return parseLeaseState(returnValue, leaseId);
  }

  /**
   * Settles an expired or exhausted lease: the provider is paid for consumed
   * calls and the consumer is refunded the rest. Permissionless on chain, so
   * any funded account can submit it.
   */
  async settle(leaseId: string, signer: Keypair): Promise<LeaseState> {
    const id = parseLeaseId(leaseId);
    const { returnValue } = await this.invoke({
      signer,
      method: 'settle',
      args: [nativeToScVal(id, { type: 'u64' })],
    });
    if (!returnValue) throw new SorobanError('settle returned no lease');
    return parseLeaseState(returnValue, leaseId);
  }

  /** Consumer exit: refunds unused calls immediately and closes the lease. */
  async revoke(leaseId: string, consumer: Keypair): Promise<LeaseState> {
    const id = parseLeaseId(leaseId);
    const { returnValue } = await this.invoke({
      signer: consumer,
      method: 'revoke',
      args: [nativeToScVal(id, { type: 'u64' })],
    });
    if (!returnValue) throw new SorobanError('revoke returned no lease');
    return parseLeaseState(returnValue, leaseId);
  }

  /** Consumer-side release / refund of an expired lease. */
  async release(
    leaseId: string,
    consumer: Keypair,
  ): Promise<{ leaseId: string; refunded: number; txHash: string; lease: LeaseState }> {
    const id = parseLeaseId(leaseId);
    try {
      const { returnValue, txHash } = await this.invoke({
        signer: consumer,
        method: 'revoke_expired_lease',
        args: [nativeToScVal(id, { type: 'u64' })],
      });
      if (!returnValue) throw new SorobanError('revoke_expired_lease returned no lease');
      const lease = parseLeaseState(returnValue, leaseId);
      const paidOut =
        lease.callsLimit === 0
          ? 0
          : Math.floor((lease.pricePaid * lease.callsUsed) / lease.callsLimit);
      const refunded = lease.pricePaid - paidOut;
      return { leaseId, refunded, txHash, lease };
    } catch (error) {
      if (error instanceof ContractCallError && error.code === 5) {
        throw new LeaseNotFoundError(leaseId);
      }
      throw error;
    }
  }

  /** Provider-side service registration / price update. */
  async registerService(
    provider: Keypair,
    service: string,
    pricePerCall: number,
  ): Promise<ServiceState> {
    validateServiceId(service);
    if (!Number.isSafeInteger(pricePerCall) || pricePerCall <= 0) {
      throw new SorobanError(`price per call must be a positive integer, got ${pricePerCall}`);
    }
    const { returnValue } = await this.invoke({
      signer: provider,
      method: 'register_service',
      args: [
        nativeToScVal(Address.fromString(provider.publicKey()), { type: 'address' }),
        nativeToScVal(service, { type: 'string' }),
        nativeToScVal(BigInt(pricePerCall), { type: 'i128' }),
      ],
    });
    if (!returnValue) throw new SorobanError('register_service returned no service');
    return parseServiceState(returnValue);
  }

  /** Reads a lease's current state by simulating `get_lease`. */
  async getLeaseState(leaseId: string): Promise<LeaseState> {
    const id = parseLeaseId(leaseId);
    try {
      const retval = await this.simulate('get_lease', [nativeToScVal(id, { type: 'u64' })]);
      return parseLeaseState(retval, leaseId);
    } catch (error) {
      if (error instanceof ContractCallError && error.code === 5) {
        throw new LeaseNotFoundError(leaseId);
      }
      throw error;
    }
  }

  /** Reads a registered service by simulating `get_service`. */
  async getService(service: string): Promise<ServiceState> {
    const retval = await this.simulate('get_service', [
      nativeToScVal(service, { type: 'string' }),
    ]);
    return parseServiceState(retval);
  }

  /** Returns a page of registered service IDs by simulating `list_services`. */
  async listServices(start = 0, limit = 50): Promise<string[]> {
    const retval = await this.simulate('list_services', [
      nativeToScVal(start, { type: 'u32' }),
      nativeToScVal(limit, { type: 'u32' }),
    ]);
    const native = scValToNative(retval);
    if (!Array.isArray(native)) return [];
    return native.map((s) => String(s));
  }

  /** Price of `calls` calls on `service`, in token smallest units. */
  async quote(service: string, calls: number): Promise<number> {
    validateServiceId(service);
    if (!Number.isInteger(calls) || calls <= 0) {
      throw new SorobanError(`calls must be a positive integer, got ${calls}`);
    }
    const retval = await this.simulate('quote', [
      nativeToScVal(service, { type: 'string' }),
      nativeToScVal(calls, { type: 'u32' }),
    ]);
    return requireFiniteNumber(scValToNative(retval), 'quote');
  }

  /** Runs a read-only contract method through `simulateTransaction`. */
  private async simulate(method: string, args: xdr.ScVal[]): Promise<xdr.ScVal> {
    const transaction = this.build(method, args, SIMULATION_SOURCE, '0');
    const simulation = await withRetry(
      () => this.timed(`simulateTransaction(${method})`, () => this.server.simulateTransaction(transaction)),
      this.sleep,
    );
    if (rpc.Api.isSimulationError(simulation)) {
      const code = contractErrorCode(simulation.error);
      throw new ContractCallError(method, code, simulation.error);
    }
    const retval = simulation.result?.retval;
    if (retval === undefined) {
      throw new SorobanError(`${method} simulation returned no value`);
    }
    return retval;
  }

  /** Submits a signed contract invocation and waits for it to be included. */
  private async invoke(params: {
    signer: Keypair;
    method: string;
    args: xdr.ScVal[];
  }): Promise<{ txHash: string; returnValue: xdr.ScVal | undefined }> {
    const method = params.method;
    const account = await this.timed(`getAccount(${method})`, () =>
      this.server.getAccount(params.signer.publicKey()),
    );
    const transaction = this.build(method, params.args, account.accountId(), account.sequenceNumber());

    const prepared = await this.timed(`prepareTransaction(${method})`, () =>
      this.server.prepareTransaction(transaction),
    );
    prepared.sign(params.signer);

    const sent = await withRetry(
      () => this.timed(`sendTransaction(${method})`, () => this.server.sendTransaction(prepared)),
      this.sleep,
    );
    this.logger.debug(`rpc sendTransaction(${method}) status=${sent.status} hash=${sent.hash}`);
    if (sent.status === 'ERROR') {
      const detail = transactionResultName(sent.errorResult?.result);
      throw new SorobanError(`${params.method} was rejected by the RPC (${sent.hash}): ${detail}`);
    }

    const confirmed = await this.awaitTransaction(sent.hash);
    if (confirmed.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new ContractCallError(
        params.method,
        contractErrorCode(JSON.stringify(confirmed)),
        `${params.method} transaction ${sent.hash} failed (${confirmed.status})`,
      );
    }
    return { txHash: sent.hash, returnValue: confirmed.returnValue };
  }

  private build(
    method: string,
    args: xdr.ScVal[],
    source: string,
    sequence: string,
  ): Transaction {
    const operation = new Contract(this.contractId).call(method, ...args);
    const account = new Account(source, sequence);
    return new TransactionBuilder(account, {
      fee: this.fee,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(this.timeout)
      .build();
  }

  private async awaitTransaction(hash: string): Promise<rpc.Api.GetTransactionResponse> {
    let lastStatus: string = 'NOT_FOUND';
    // Scoped signal handler: lets a user interrupt a slow wait and learn the
    // transaction hash instead of seeing a raw stack trace. Any previously
    // registered SIGINT listeners are suspended for the duration of the wait
    // and restored in `finally` so a single SIGINT is only handled once.
    const previousListeners = process.listeners('SIGINT');
    process.removeAllListeners('SIGINT');
    let interruptResolve: (() => void) | undefined;
    const interrupt = new Promise<void>((resolve) => {
      interruptResolve = resolve;
    });
    const onSignal = () => {
      interruptResolve?.();
    };
    process.once('SIGINT', onSignal);
    try {
      for (let attempt = 0; attempt < this.txPollAttempts; attempt += 1) {
        const start = performance.now();
        const result = await this.server.getTransaction(hash);
        lastStatus = result.status;
        this.logger.debug(
          `rpc getTransaction attempt ${attempt + 1}/${this.txPollAttempts} status=${result.status} in ${elapsedMs(start)}ms`,
        );
        if (
          result.status === rpc.Api.GetTransactionStatus.SUCCESS ||
          result.status === rpc.Api.GetTransactionStatus.FAILED
        ) {
          return result;
        }
        if (attempt < this.txPollAttempts - 1) {
          const outcome = await interruptibleSleep(this.txPollIntervalMs, interrupt);
          if (outcome === 'interrupted') {
            throw new TransactionInterruptedError(hash);
          }
        }
      }
      throw new SorobanError(`timed out waiting for transaction ${hash} (last status: ${lastStatus})`);
    } finally {
      process.removeListener('SIGINT', onSignal);
      for (const listener of previousListeners) process.on('SIGINT', listener);
    }
  }
}

function validateLeaseParams(params: CreateLeaseParams): void {
  if (!params.service) {
    throw new SorobanError('service id must not be empty');
  }
  validateServiceId(params.service);
  if (!Number.isInteger(params.calls) || params.calls <= 0) {
    throw new SorobanError(`calls must be a positive integer, got ${params.calls}`);
  }
  if (!Number.isInteger(params.duration) || params.duration <= 0) {
    throw new SorobanError(`duration must be a positive integer, got ${params.duration}`);
  }
}

/** Best-effort human name for a rejected transaction's result code. */
function transactionResultName(result: unknown): string {
  if (typeof result === 'object' && result !== null) {
    const type = (result as { type?: unknown }).type;
    if (typeof type === 'string') return type;
    const name = (result as { name?: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return 'unknown error';
}

/**
 * Validates an RPC URL ensuring it is a valid http: or https: URL.
 * http: is only allowed for local/localhost URLs, matching the SDK's allowHttp rule.
 *
 * @throws SorobanError if the URL is invalid or does not meet the scheme requirements
 */
export function validateRpcUrl(url: string): void {
  if (!url.includes('://')) {
    throw new SorobanError(`invalid RPC URL "${url}": must be a valid URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SorobanError(`invalid RPC URL "${url}": must be a valid URL`);
  }

  const scheme = parsed.protocol;
  if (scheme !== 'http:' && scheme !== 'https:') {
    throw new SorobanError(`invalid RPC URL "${url}": scheme must be http: or https:, got ${scheme}`);
  }

  // Allow http: only for localhost/127.0.0.1
  if (scheme === 'http:') {
    const hostname = parsed.hostname;
    if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '::1' && hostname !== '[::1]') {
      throw new SorobanError(
        `invalid RPC URL "${url}": http: is only allowed for localhost, not ${hostname}`,
      );
    }
  }
}

function createRpcServer(url: string): SorobanRpc {
  validateRpcUrl(url);
  return new rpc.Server(url, { allowHttp: url.startsWith('http://') }) as unknown as SorobanRpc;
}
