import { LeaseNotFoundError, SorobanClient, type LeaseState } from '../client/soroban.js';
import {
  parseSessionToken,
  verifySessionToken,
  TokenVerificationError,
  type SessionTokenPayload,
} from '../token.js';
import { renderError } from '../error-renderer.js';
import type { CliIo } from '../index.js';
import type { Logger } from '../logger.js';
import { redactToken } from '../errors.js';
import {
  fileSessionStore,
  SessionStoreError,
  type LeaseSession,
  type NetworkArgs,
  type SessionStore,
} from './lease.js';

export interface StatusArgs extends NetworkArgs {
  lease?: string | undefined;
  token?: string | undefined;
  checkChain?: boolean | undefined;
  /** Summarise every stored unexpired session instead of a single lease. */
  all?: boolean | undefined;
  json: boolean;
}

/** Default number of `get_lease` lookups `status --all` runs at once. */
export const STATUS_ALL_CONCURRENCY = 4;

export interface LeaseStateProvider {
  getLeaseState(leaseId: string): Promise<LeaseState>;
}

export interface StatusDeps {
  createClient?: (args: StatusArgs) => Pick<SorobanClient, 'getLeaseState'>;
  leaseStateProvider?: LeaseStateProvider;
  now?: () => number;
  networkName?: string | undefined;
  contractId?: string | undefined;
  /** `--verbose` diagnostics for the default Soroban client. */
  logger?: Logger;
  /** Session store read by `--all` (default: `.keylease/sessions.json`). */
  store?: SessionStore;
  /** Maximum concurrent lease lookups for `--all` (default: {@link STATUS_ALL_CONCURRENCY}). */
  concurrency?: number;
}

interface CheckResult {
  passed: boolean;
  detail: string;
}

interface TokenChainChecks {
  signature: CheckResult;
  expiry: CheckResult;
  lease_active: CheckResult;
  consumer_match: CheckResult;
  quota: CheckResult;
  lease_id_match?: CheckResult;
}

function defaultCreateClient(args: StatusArgs, logger?: Logger): Pick<SorobanClient, 'getLeaseState'> {
  return SorobanClient.fromEnv({
    KEYLEASE_NETWORK: args.network,
    KEYLEASE_RPC_URL: args.rpc,
    KEYLEASE_CONTRACT_ID: args.contract,
  }, undefined, { logger });
}

function renderTokenChecks(
  payload: SessionTokenPayload | null,
  checks: TokenChainChecks,
  lease: LeaseState | null,
  io: CliIo,
  json: boolean,
): void {
  if (json) {
    io.out(JSON.stringify({ token: payload, checks, lease }, null, 2));
    return;
  }

  io.out('Session token chain check');
  io.out(`  signature      : ${checks.signature.passed ? 'PASS' : 'FAIL'} (${checks.signature.detail})`);
  io.out(`  expiry         : ${checks.expiry.passed ? 'PASS' : 'FAIL'} (${checks.expiry.detail})`);
  if (checks.lease_id_match) {
    io.out(
      `  lease id match : ${checks.lease_id_match.passed ? 'PASS' : 'FAIL'} (${checks.lease_id_match.detail})`,
    );
  }
  io.out(`  lease active   : ${checks.lease_active.passed ? 'PASS' : 'FAIL'} (${checks.lease_active.detail})`);
  io.out(`  consumer match : ${checks.consumer_match.passed ? 'PASS' : 'FAIL'} (${checks.consumer_match.detail})`);
  io.out(`  quota          : ${checks.quota.passed ? 'PASS' : 'FAIL'} (${checks.quota.detail})`);
  if (lease !== null) io.out(`  service        : ${lease.service}`);
}

function failedChainChecks(detail: string): Pick<
  TokenChainChecks,
  'lease_active' | 'consumer_match' | 'quota'
> {
  return {
    lease_active: { passed: false, detail },
    consumer_match: { passed: false, detail },
    quota: { passed: false, detail },
  };
}

async function checkTokenOnChain(
  args: StatusArgs,
  io: CliIo,
  deps: StatusDeps,
): Promise<number> {
  const now = Math.floor((deps.now ?? Date.now)() / 1000);
  let payload: SessionTokenPayload;
  try {
    payload = parseSessionToken(args.token ?? '').payload;
  } catch (error) {
    if (args.json) {
      renderError(error, io, true);
      return 1;
    }
    const detail =
      error instanceof TokenVerificationError ? error.message : String(error);
    io.err(`error: ${redactToken(args.token ?? '')}: ${detail}`);
    const checks: TokenChainChecks = {
      signature: { passed: false, detail: redactToken(detail) },
      expiry: { passed: false, detail: 'cannot evaluate an invalid token' },
      ...failedChainChecks('not checked because the token could not be parsed'),
    };
    renderTokenChecks(null, checks, null, io, args.json);
    return 1;
  }

  let tokenError: TokenVerificationError | null = null;
  try {
    verifySessionToken(args.token ?? '', { now });
  } catch (error) {
    if (!(error instanceof TokenVerificationError)) throw error;
    tokenError = error;
  }

  const signaturePassed =
    tokenError === null ||
    tokenError.code === 'token_expired' ||
    tokenError.code === 'token_not_yet_valid';
  const expiryPassed =
    payload.exp > now && tokenError?.code !== 'token_not_yet_valid';
  const checks: TokenChainChecks = {
    signature: {
      passed: signaturePassed,
      detail: signaturePassed
        ? 'token signature is valid'
        : (tokenError?.message ?? 'token signature is invalid'),
    },
    expiry: {
      passed: expiryPassed,
      detail: expiryPassed
        ? `expires at ${new Date(payload.exp * 1000).toISOString()}`
        : (tokenError?.message ?? 'token has expired'),
    },
    lease_active: { passed: false, detail: 'not checked' },
    consumer_match: { passed: false, detail: 'not checked' },
    quota: { passed: false, detail: 'not checked' },
  };
  if (args.lease !== undefined) {
    checks.lease_id_match = {
      passed: args.lease === payload.lease_id,
      detail: args.lease === payload.lease_id ? 'matches token lease id' : 'does not match token lease id',
    };
  }

  let lease: LeaseState | null = null;
  if (!signaturePassed) {
    Object.assign(
      checks,
      failedChainChecks('not checked because the token signature is invalid'),
    );
  } else {
    try {
      const provider =
        deps.leaseStateProvider ?? deps.createClient?.(args) ?? defaultCreateClient(args, deps.logger);
      lease = await provider.getLeaseState(payload.lease_id);
      const active =
        lease.leaseId === payload.lease_id &&
        lease.active &&
        !lease.settled &&
        lease.expiresAt > now;
      const consumerMatches = lease.consumer === payload.consumer;
      const remaining = lease.callsLimit - lease.callsUsed;
      const quotaAvailable = remaining > 0;
      checks.lease_active = {
        passed: active,
        detail: active
          ? 'lease is active and unexpired'
          : lease.leaseId !== payload.lease_id
            ? `chain returned lease ${lease.leaseId} instead of ${payload.lease_id}`
            : 'lease is inactive, settled, or expired',
      };
      checks.consumer_match = {
        passed: consumerMatches,
        detail: consumerMatches ? 'on-chain consumer matches token' : 'on-chain consumer differs from token',
      };
      checks.quota = {
        passed: quotaAvailable,
        detail: `${Math.max(0, remaining)} calls remaining (${lease.callsUsed}/${lease.callsLimit} used)`,
      };
    } catch (error) {
      const detail = `chain lookup failed: ${error instanceof Error ? error.message : String(error)}`;
      Object.assign(checks, failedChainChecks(detail));
    }
  }

  renderTokenChecks(payload, checks, lease, io, args.json);
  return Object.values(checks).every((check) => check.passed) ? 0 : 1;
}

function renderState(
  state: LeaseState,
  io: CliIo,
  json: boolean,
  networkName?: string,
  contractId?: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): void {
  const expired = state.expiresAt <= nowSeconds;
  const remainingCalls =
    state.active && !state.settled && !expired
      ? Math.max(0, state.callsLimit - state.callsUsed)
      : 0;
  const pricePerCall = state.callsLimit > 0 ? state.pricePaid / state.callsLimit : 0;
  if (json) {
    io.out(
      JSON.stringify(
        {
          ...state,
          pricePerCall,
          remainingCalls,
          ...(networkName !== undefined ? { network: networkName } : {}),
          ...(contractId !== undefined ? { contract_id: contractId } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }
  io.out(`Lease ${state.leaseId}`);
  if (networkName !== undefined) io.out(`  network    : ${networkName}`);
  if (contractId !== undefined) io.out(`  contract   : ${contractId}`);
  io.out(`  service    : ${state.service}`);
  io.out(`  provider   : ${state.provider}`);
  io.out(`  consumer   : ${state.consumer}`);
  io.out(`  calls      : ${state.callsUsed}/${state.callsLimit}`);
  io.out(`  remaining  : ${remainingCalls}`);
  io.out(`  escrow     : ${state.pricePaid} (paid into keylease-core)`);
  io.out(`  price/call : ${pricePerCall}`);
  io.out(`  expires at : ${new Date(state.expiresAt * 1000).toISOString()}${expired ? ' (expired)' : ''}`);
  io.out(`  active     : ${state.active ? 'yes' : 'no'}`);
  io.out(`  settled    : ${state.settled ? 'yes' : 'no'}`);
}

/** Why a stored lease cannot be used right now. */
export type UnavailableReason = 'expired' | 'closed' | 'inactive' | 'not_found' | 'error';

/** One line of `keylease status --all`. */
export interface LeaseSummaryRow {
  lease_id: string;
  service: string;
  /** `active` and `exhausted` leases are live on chain; everything else is `unavailable`. */
  status: 'active' | 'exhausted' | 'unavailable';
  reason?: UnavailableReason;
  /** Error text for `reason: "error"` (tokens redacted). */
  error?: string;
  calls_used: number | null;
  calls_limit: number;
  calls_remaining: number | null;
  expires_at: number;
}

export interface StatusAllSummary {
  leases: LeaseSummaryRow[];
  /** Stored sessions skipped because they had already expired locally. */
  skipped_expired: number;
}

const REASON_TEXT: Record<UnavailableReason, string> = {
  expired: 'expired',
  closed: 'settled or revoked',
  inactive: 'inactive',
  not_found: 'not found on chain',
  error: 'lookup failed',
};

/**
 * Runs `task` over `items` with at most `limit` promises in flight, keeping the
 * input order in the result. `task` must not reject.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index] as T);
    }
  };
  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

/**
 * Picks the stored sessions to look up: unexpired ones only, one per lease id
 * (the latest-expiring copy wins when a lease id is stored more than once).
 */
export function selectSessionsForSummary(
  sessions: Record<string, LeaseSession[]>,
  nowSeconds: number,
): { selected: LeaseSession[]; skippedExpired: number } {
  const byLease = new Map<string, LeaseSession>();
  let skippedExpired = 0;
  for (const session of Object.values(sessions).flat()) {
    if (session.expiresAt <= nowSeconds) {
      skippedExpired += 1;
      continue;
    }
    const existing = byLease.get(session.leaseId);
    if (existing === undefined || session.expiresAt > existing.expiresAt) {
      byLease.set(session.leaseId, session);
    }
  }
  const selected = [...byLease.values()].sort(
    (left, right) =>
      left.service.localeCompare(right.service) || left.leaseId.localeCompare(right.leaseId),
  );
  return { selected, skippedExpired };
}

/** Classifies a lease's chain state for the summary table. */
export function summariseLease(
  session: LeaseSession,
  state: LeaseState,
  nowSeconds: number,
): LeaseSummaryRow {
  const remaining = Math.max(0, state.callsLimit - state.callsUsed);
  const base = {
    lease_id: session.leaseId,
    service: state.service || session.service,
    calls_used: state.callsUsed,
    calls_limit: state.callsLimit,
    calls_remaining: remaining,
    expires_at: state.expiresAt,
  };
  let reason: UnavailableReason | undefined;
  if (state.settled) reason = 'closed';
  else if (!state.active) reason = 'inactive';
  else if (state.expiresAt <= nowSeconds) reason = 'expired';
  if (reason !== undefined) return { ...base, status: 'unavailable', reason };
  return { ...base, status: remaining === 0 ? 'exhausted' : 'active' };
}

function unavailableRow(session: LeaseSession, error: unknown): LeaseSummaryRow {
  const base = {
    lease_id: session.leaseId,
    service: session.service,
    status: 'unavailable' as const,
    calls_used: null,
    calls_limit: session.callsLimit,
    calls_remaining: null,
    expires_at: session.expiresAt,
  };
  if (error instanceof LeaseNotFoundError) return { ...base, reason: 'not_found' };
  const message = error instanceof Error ? error.message : String(error);
  return { ...base, reason: 'error', error: redactToken(message) };
}

function renderSummaryTable(summary: StatusAllSummary, io: CliIo): void {
  const headers = ['SERVICE', 'LEASE ID', 'USED/LIMIT', 'REMAINING', 'EXPIRES AT', 'STATUS'];
  const values = summary.leases.map((row) => [
    row.service,
    row.lease_id,
    `${row.calls_used ?? '?'}/${row.calls_limit}`,
    row.calls_remaining === null ? '-' : String(row.calls_remaining),
    new Date(row.expires_at * 1000).toISOString(),
    row.status === 'unavailable' && row.reason !== undefined
      ? `unavailable (${REASON_TEXT[row.reason]})`
      : row.status,
  ]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...values.map((cells) => cells[index]?.length ?? 0)),
  );
  const render = (cells: string[]) =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ').trimEnd();

  if (summary.leases.length === 0) {
    io.out('(no unexpired stored sessions)');
  } else {
    io.out(render(headers));
    for (const cells of values) io.out(render(cells));
  }
  for (const row of summary.leases) {
    if (row.reason === 'error' && row.error !== undefined) {
      io.out(`  ${row.lease_id}: ${row.error}`);
    }
  }
  if (summary.skipped_expired > 0) {
    io.out(
      `(${summary.skipped_expired} expired stored session${summary.skipped_expired === 1 ? '' : 's'} skipped; run "keylease sessions --prune" to remove)`,
    );
  }
}

/**
 * `keylease status --all`: looks up chain state for every stored unexpired
 * session (deduplicated by lease id, with limited concurrency) and prints usage
 * against limits. A lease that is expired, closed, missing or whose lookup
 * fails is reported as unavailable; it never fails the whole command.
 */
async function statusAllCommand(args: StatusArgs, io: CliIo, deps: StatusDeps): Promise<number> {
  const nowSeconds = Math.floor((deps.now ?? Date.now)() / 1000);
  const store = deps.store ?? fileSessionStore();
  let sessions: Record<string, LeaseSession[]>;
  try {
    sessions = await store.load();
  } catch (error) {
    if (!(error instanceof SessionStoreError && error.code === 'missing')) throw error;
    sessions = {};
  }

  const { selected, skippedExpired } = selectSessionsForSummary(sessions, nowSeconds);
  const provider: LeaseStateProvider | undefined =
    selected.length === 0
      ? undefined
      : (deps.leaseStateProvider ??
        deps.createClient?.(args) ??
        defaultCreateClient(args, deps.logger));

  const leases = await mapWithConcurrency(
    selected,
    deps.concurrency ?? STATUS_ALL_CONCURRENCY,
    async (session) => {
      try {
        const state = await (provider as LeaseStateProvider).getLeaseState(session.leaseId);
        return summariseLease(session, state, nowSeconds);
      } catch (error) {
        return unavailableRow(session, error);
      }
    },
  );

  const summary: StatusAllSummary = { leases, skipped_expired: skippedExpired };
  if (args.json) {
    io.out(JSON.stringify(summary, null, 2));
  } else {
    renderSummaryTable(summary, io);
  }
  return 0;
}

/**
 * `keylease status --all`               → summarises every stored unexpired session
 * `keylease status --lease <id>`        → reads live state from Soroban RPC
 * `keylease status --token <token>`     → verifies a session token offline
 * `keylease status --token <token> --check-chain` → also checks current lease state
 */
export async function statusCommand(
  args: StatusArgs,
  io: CliIo,
  deps: StatusDeps = {},
): Promise<number> {
  const now = deps.now ?? (() => Date.now());

  if (args.all) return statusAllCommand(args, io, deps);

  if (args.token) {
    if (args.checkChain) return checkTokenOnChain(args, io, deps);
    try {
      const payload = verifySessionToken(args.token, {
        now: Math.floor(now() / 1000),
        expectedLeaseId: args.lease,
      });
      const expiresIn = payload.exp - Math.floor(now() / 1000);
      if (args.json) {
        io.out(JSON.stringify(payload, null, 2));
      } else {
        io.out('Session token is valid');
        io.out(`  lease id   : ${payload.lease_id}`);
        io.out(`  consumer   : ${payload.consumer}`);
        if (payload.service !== undefined) io.out(`  service    : ${payload.service}`);
        io.out(`  expires at : ${new Date(payload.exp * 1000).toISOString()} (${expiresIn}s left)`);
      }
      return 0;
    } catch (error) {
      if (error instanceof TokenVerificationError) {
        renderError(error, io, args.json);
        return 1;
      }
      throw error;
    }
  }

  if (!args.lease) {
    io.err('status requires either --lease <id> or --token <session-token>');
    return 2;
  }

  const createClient = deps.createClient ?? ((a: StatusArgs) => defaultCreateClient(a, deps.logger));
  const state = await (
    deps.leaseStateProvider ?? createClient(args)
  ).getLeaseState(args.lease);
  
  // Resolve network name and truncated contract id
  const networkName = 'networkName' in deps ? deps.networkName : (args.network ?? 'testnet');
  const contractId = 'contractId' in deps ? deps.contractId : args.contract;
  const contractIdTruncated = contractId
    ? `${contractId.slice(0, 8)}...${contractId.slice(-9)}`
    : undefined;

  renderState(state, io, args.json, networkName, contractIdTruncated, Math.floor(now() / 1000));
  return 0;
}
