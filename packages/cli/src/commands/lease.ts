import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Keypair } from '@stellar/stellar-sdk';
import { mintSessionToken } from '../token.js';
import { SorobanClient, type CreateLeaseResult } from '../client/soroban.js';
import { CliError } from '../errors.js';
import type { CliIo } from '../index.js';
import type { Logger } from '../logger.js';

/**
 * Where acquired leases are remembered so `keylease env` can find them.
 *
 * Storage format (v2):
 *   {
 *     "[service-id]": [
 *       { leaseId, consumer, token, callsLimit, issuedAt, expiresAt, ... },
 *       { ... }
 *     ]
 *   }
 *
 * Multiple leases per service support parallel acquisitions and renewals.
 * This file is git-ignored and should not be committed to version control.
 * The store is read-only from the CLI's perspective (no mutations via env command).
 *
 * Backward compatibility:
 *   Old v1 format { "[service]": LeaseSession } is automatically migrated
 *   to v2 format on first load, converting single sessions to arrays.
 */
/** Environment variable that relocates the session store base directory. */
export const KEYLEASE_HOME_ENV = 'KEYLEASE_HOME';

/** Directory inside the base that holds the session store. */
export const SESSION_STORE_DIR = '.keylease';

/** Session store file name inside {@link SESSION_STORE_DIR}. */
export const SESSION_STORE_FILE = 'sessions.json';

/** Default session store path relative to the base directory. */
export const SESSION_STORE_PATH = `${SESSION_STORE_DIR}/${SESSION_STORE_FILE}`;

export interface SessionStorePathOptions {
  /** Working directory used when KEYLEASE_HOME is unset or relative (default: `process.cwd()`). */
  cwd?: string;
  /** Environment consulted for KEYLEASE_HOME (default: `process.env`). */
  env?: Record<string, string | undefined>;
  /** Platform used to decide tilde expansion (default: `process.platform`). */
  platform?: NodeJS.Platform;
  /** Home directory used to expand a leading `~` on POSIX (default: `os.homedir()`). */
  homeDir?: string;
}

/**
 * Resolves the directory that holds `.keylease/sessions.json`.
 *
 * - An unset or empty KEYLEASE_HOME keeps the working directory as the base.
 * - An absolute KEYLEASE_HOME is used as-is.
 * - A relative KEYLEASE_HOME is resolved against the working directory.
 * - On POSIX only, a leading `~` or `~/` expands to the home directory. A
 *   `~user` form is not expanded; it stays a literal path segment.
 * - On Windows `~` is never expanded.
 */
export function resolveSessionStoreBase(options: SessionStorePathOptions = {}): string {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const configured = env[KEYLEASE_HOME_ENV];
  if (configured === undefined || configured.length === 0) {
    return resolve(cwd);
  }
  if (platform !== 'win32' && (configured === '~' || configured.startsWith('~/'))) {
    const home = options.homeDir ?? homedir();
    return configured === '~' ? resolve(home) : resolve(home, configured.slice(2));
  }
  return resolve(cwd, configured);
}

/** Full path of the session store file, `.keylease/sessions.json` under the resolved base. */
export function resolveSessionStorePath(options: SessionStorePathOptions = {}): string {
  return join(resolveSessionStoreBase(options), SESSION_STORE_DIR, SESSION_STORE_FILE);
}

export interface NetworkArgs {
  network?: string | undefined;
  rpc?: string | undefined;
  contract?: string | undefined;
}

export interface TransactionArgs extends NetworkArgs {
  fee?: number | undefined;
  timeout?: number | undefined;
  /** Transaction confirmation polling interval in milliseconds. */
  pollIntervalMs?: number | undefined;
}

export const DEFAULT_LIST_SERVICES_PAGE_SIZE = 50;
export const MAX_SERVICE_PAGE_SIZE = 50;
export const DEFAULT_CONSUMER_LEASES_PAGE_SIZE = 50;
export const DEFAULT_INDEX_TIMEOUT_MS = 30_000;

export interface AcquireArgs extends TransactionArgs {
  service: string;
  calls: number;
  duration: number;
  /** Consumer secret seed; required unless `dryRun` is set. */
  secret?: string | undefined;
  dryRun: boolean;
  /** Poll `get_consumer_leases` until the newly created lease id appears. */
  waitForIndex?: boolean;
  /** Maximum milliseconds to wait for consumer index visibility (default: 30s). */
  indexTimeoutMs?: number;
  json: boolean;
  quiet?: boolean;
}

export interface EnvArgs {
  service: string;
  file: string;
  json: boolean;
  lease?: string;
  /** Remove the KeyLease-managed keys from `file` instead of writing them. */
  unset?: boolean;
  /** Emit `export KEY=value` assignments instead of bare `KEY=value`. */
  export?: boolean;
  quiet?: boolean | undefined;
}

export interface QuoteArgs extends NetworkArgs {
  service?: string | undefined;
  calls: number;
  all?: boolean | undefined;
  json: boolean;
}

/** A locally stored lease session produced by `keylease acquire`. */
export interface LeaseSession {
  service: string;
  leaseId: string;
  consumer: string;
  token: string;
  callsLimit: number;
  /** Calls already consumed, when recorded locally. Optional and never trusted over the chain. */
  callsUsed?: number;
  /** Total escrowed amount in token smallest units. Optional for legacy sessions. */
  pricePaid?: number;
  /** Amount per call in token smallest units. Optional for legacy sessions. */
  pricePerCall?: number;
  issuedAt: number;
  expiresAt: number;
  txHash: string | null;
  network: string;
}

export interface SessionStore {
  load(): Promise<Record<string, LeaseSession[]>>;
  save(session: LeaseSession): Promise<void>;
  saveAll(sessions: Record<string, LeaseSession[]>): Promise<void>;
}

export class SessionStoreError extends Error {
  declare readonly code: 'missing' | 'corrupt' | 'unreadable' | 'locked';
  constructor(
    code: 'missing' | 'corrupt' | 'unreadable' | 'locked',
    path: string,
  ) {
    let message: string;
    if (code === 'locked') {
      message =
        `Cannot write session store at ${path}: locked. Another keylease process holds ` +
        `${path}.lock; wait for it to finish, or delete the lock file if no keylease ` +
        'command is running.';
    } else {
      const guidance =
        code === 'missing'
          ? 'Run `keylease acquire` to create a stored lease.'
          : code === 'corrupt'
            ? 'Back up or repair the file, then run this command again.'
            : 'Check file permissions and try again.';
      message = `Cannot read session store at ${path}: ${code}. ${guidance}`;
    }
    super(message);
    this.code = code;
    this.name = 'SessionStoreError';
  }
}

export interface FileSessionStoreOptions extends SessionStorePathOptions {
  /** How long to wait for another process's lock before giving up. */
  lockTimeoutMs?: number;
  /** A lock file older than this is considered abandoned and removed once. */
  staleLockMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
const DEFAULT_STALE_LOCK_MS = 10_000;
const LOCK_POLL_MS = 25;

/** Per-path tail of the in-process write queue. */
const pendingWrites = new Map<string, Promise<unknown>>();

function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Takes an exclusive `<path>.lock` (O_CREAT | O_EXCL) for cross-process
 * safety. A lock older than `staleLockMs` is removed and retried once; if the
 * lock is still held after `timeoutMs`, fails with a `locked` error.
 */
async function acquireLock(
  path: string,
  timeoutMs: number,
  staleLockMs: number,
): Promise<() => Promise<void>> {
  const lockPath = `${path}.lock`;
  const deadline = Date.now() + timeoutMs;
  let removedStale = false;
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      return async () => {
        await unlink(lockPath).catch(() => undefined);
      };
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }

    if (!removedStale) {
      const info = await stat(lockPath).catch(() => null);
      if (info && Date.now() - info.mtimeMs > staleLockMs) {
        removedStale = true;
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
    }
    if (Date.now() >= deadline) throw new SessionStoreError('locked', path);
    await delay(LOCK_POLL_MS);
  }
}

/** Writes `contents` to a sibling temp file, then renames it over `path`. */
async function writeAtomic(path: string, contents: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(tmp, contents, { mode: 0o600 });
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

export interface AcquireDeps {
  createClient?: (args: AcquireArgs) => AcquireClient;
  store?: SessionStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  readSecretFromStdin?: () => Promise<string>;
  /** `--verbose` diagnostics for the default Soroban client. */
  logger?: Logger;
}

type AcquireClient = Pick<SorobanClient, 'createLease'> &
  Partial<Pick<SorobanClient, 'quote' | 'getLeaseState' | 'getConsumerLeases'>>;

export interface EnvDeps {
  store?: SessionStore;
  readFile?: (path: string) => Promise<string>;
  writeFile?: (path: string, contents: string) => Promise<void>;
  chmod?: (path: string, mode: number) => Promise<void>;
  now?: () => number;
}

/** Suffix appended to the target env path for the pre-rewrite backup. */
export const ENV_BACKUP_SUFFIX = '.bak';

export type QuoteClient = Pick<SorobanClient, 'quote'> &
  Partial<Pick<SorobanClient, 'listServices' | 'getService'>>;

export interface QuoteDeps {
  createClient?: (args: QuoteArgs) => QuoteClient;
  pageSize?: number;
  /** `--verbose` diagnostics for the default Soroban client. */
  logger?: Logger;
}

function isLeaseSession(value: unknown): value is LeaseSession {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const session = value as Record<string, unknown>;
  return (
    typeof session['service'] === 'string' &&
    typeof session['leaseId'] === 'string' &&
    typeof session['consumer'] === 'string' &&
    typeof session['token'] === 'string' &&
    typeof session['callsLimit'] === 'number' &&
    Number.isFinite(session['callsLimit']) &&
    (session['callsUsed'] === undefined ||
      (typeof session['callsUsed'] === 'number' &&
        Number.isFinite(session['callsUsed']) &&
        session['callsUsed'] >= 0)) &&
    (session['pricePaid'] === undefined ||
      (typeof session['pricePaid'] === 'number' && Number.isFinite(session['pricePaid']))) &&
    (session['pricePerCall'] === undefined ||
      (typeof session['pricePerCall'] === 'number' && Number.isFinite(session['pricePerCall']))) &&
    typeof session['issuedAt'] === 'number' &&
    Number.isFinite(session['issuedAt']) &&
    typeof session['expiresAt'] === 'number' &&
    Number.isFinite(session['expiresAt']) &&
    (typeof session['txHash'] === 'string' || session['txHash'] === null) &&
    typeof session['network'] === 'string'
  );
}

/** Migrates v1 format { [service]: LeaseSession } to v2 format { [service]: LeaseSession[] } */
function migrateSessionsV1ToV2(
  parsed: unknown,
): Record<string, LeaseSession[]> {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }

  const result: Record<string, LeaseSession[]> = {};
  for (const [service, value] of Object.entries(parsed)) {
    // Check if this is a v1 single session or already v2 array format
    if (Array.isArray(value)) {
      // v2 format: validate each item
      const sessions: LeaseSession[] = [];
      for (const item of value) {
        if (isLeaseSession(item)) {
          sessions.push(item);
        }
      }
      if (sessions.length > 0) {
        result[service] = sessions;
      }
    } else if (isLeaseSession(value)) {
      // v1 format: wrap single session in array
      result[service] = [value];
    }
  }
  return result;
}

/**
 * Selects the best lease for a service: newest unexpired, or explicit by ID.
 *
 * Selection logic:
 *   - If leaseId is provided: returns that lease (even if expired), or undefined if not found
 *   - Otherwise: returns the newest unexpired lease by issuedAt, or undefined if all expired
 *
 * This enables:
 *   - Default behavior: env picks the most recent valid lease automatically
 *   - Explicit override: --lease <id> forces a specific lease
 *   - Renewal support: multiple concurrent leases are tracked, with newer ones preferred
 *
 * @param sessions - All leases for a service
 * @param now - Current time in seconds (Unix epoch)
 * @param leaseId - Optional explicit lease ID to select
 * @returns The selected lease or undefined if selection fails
 */
export function selectLease(
  sessions: LeaseSession[],
  now: number,
  leaseId?: string,
): LeaseSession | undefined {
  if (leaseId) {
    // Explicit lease selection
    return sessions.find((s) => s.leaseId === leaseId);
  }

  // Find newest unexpired lease
  const unexpired = sessions.filter((s) => s.expiresAt > now);
  if (unexpired.length === 0) return undefined;

  // Sort by issuedAt descending (most recent first)
  return unexpired.sort((a, b) => b.issuedAt - a.issuedAt)[0];
}

/**
 * File-backed store for lease sessions, one JSON document keyed by service id.
 *
 * Storage schema (v2):
 *   {
 *     "[service-id]": [LeaseSession, LeaseSession, ...],
 *     ...
 *   }
 *
 * Migration from v1:
 *   The store automatically detects and migrates the old single-session format
 *   { "[service]": LeaseSession } to the new array format on load. This is
 *   transparent to callers; save() always writes v2 format.
 *
 * Idempotent saves:
 *   save() replaces any lease with the same leaseId (keeping array size constant
 *   for a given lease), ensuring multiple saves of the same acquisition are safe.
 *
 * File permissions:
 *   Created with mode 0o600 (owner read/write only) to protect sensitive tokens.
 *
 * Concurrency:
 *   This is a local cache, not a database. Writes are serialized per path within
 *   the process, guarded across processes by a best-effort `<path>.lock` file,
 *   and land via an atomic temp-file rename so readers never see a torn file.
 */
export function fileSessionStore(
  cwd: string = process.cwd(),
  options: FileSessionStoreOptions = {},
): SessionStore {
  const path = resolveSessionStorePath({
    cwd,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
  });
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;

  /** Runs `task` after every earlier write to `path` in this process, under the file lock. */
  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const previous = pendingWrites.get(path) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const release = await acquireLock(path, lockTimeoutMs, staleLockMs);
        try {
          return await task();
        } finally {
          await release();
        }
      });
    pendingWrites.set(path, run);
    void run
      .finally(() => {
        if (pendingWrites.get(path) === run) pendingWrites.delete(path);
      })
      .catch(() => undefined);
    return run;
  }

  const writeSessions = (sessions: Record<string, LeaseSession[]>): Promise<void> =>
    writeAtomic(path, `${JSON.stringify(sessions, null, 2)}\n`);

  return {
    async load(): Promise<Record<string, LeaseSession[]>> {
      let raw: string;
      try {
        raw = await readFile(path, 'utf8');
      } catch (error) {
        throw new SessionStoreError(errorCode(error) === 'ENOENT' ? 'missing' : 'unreadable', path);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new SessionStoreError('corrupt', path);
      }

      const sessions = migrateSessionsV1ToV2(parsed);
      if (Object.keys(sessions).length === 0 && raw.trim().length > 0) {
        // Had content but no valid sessions were migrated
        throw new SessionStoreError('corrupt', path);
      }
      return sessions;
    },
    async save(session: LeaseSession): Promise<void> {
      await exclusive(async () => {
        let sessions: Record<string, LeaseSession[]>;
        try {
          sessions = await this.load();
        } catch (error) {
          if (!(error instanceof SessionStoreError) || error.code !== 'missing') throw error;
          sessions = {};
        }

        // Add or update lease in array (idempotent: replace if same leaseId exists)
        const list = sessions[session.service] ?? [];
        const idx = list.findIndex((s) => s.leaseId === session.leaseId);
        if (idx >= 0) {
          list[idx] = session;
        } else {
          list.push(session);
        }
        sessions[session.service] = list;
        await writeSessions(sessions);
      });
    },
    async saveAll(sessions: Record<string, LeaseSession[]>): Promise<void> {
      await exclusive(() => writeSessions(sessions));
    },
  };
}

/**
 * Resolves the consumer secret with precedence: flag value > KEYLEASE_SECRET env var > stdin.
 * If secret is '-', reads one line from stdin without echoing (like `read -s`).
 * If secret is undefined, checks KEYLEASE_SECRET environment variable.
 * If neither is provided, reads from stdin.
 * 
 * @param secretArg - The --secret flag value (may be '-' for stdin or undefined for env/stdin fallback)
 * @param deps - Optional dependencies for reading from stdin (used for testing)
 */
export async function resolveConsumerSecret(
  secretArg: string | undefined,
  deps?: { readSecretFromStdin?: () => Promise<string> },
): Promise<string> {
  // Precedence 1: --secret flag value (except '-' which means stdin)
  if (secretArg && secretArg !== '-') {
    return secretArg;
  }

  // Precedence 2: KEYLEASE_SECRET environment variable
  const envSecret = process.env['KEYLEASE_SECRET'];
  if (envSecret && secretArg !== '-') {
    return envSecret;
  }

  // Precedence 3 or fallback: Read from stdin without echoing
  const reader = deps?.readSecretFromStdin ?? readSecretFromStdin;
  return reader();
}

/**
 * Reads one line from stdin without echoing, similar to `read -s` in bash.
 */
export async function readSecretFromStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr, // Write prompts to stderr to keep stdout clean
    });

    // Disable echo on the input stream
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }

    rl.question('', (secret) => {
      // Restore normal mode and output a newline
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(false);
      }
      process.stderr.write('\n');
      rl.close();
      resolve(secret);
    });

    // Handle errors
    rl.on('error', (error) => {
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(false);
      }
      rl.close();
      reject(error);
    });
  });
}

export function parseConsumerSecret(secret: string): Keypair {
  try {
    return Keypair.fromSecret(secret);
  } catch {
    throw new Error('--secret must be a valid Stellar secret seed (starts with "S")');
  }
}

function defaultCreateClient(args: AcquireArgs, logger?: Logger): AcquireClient {
  return SorobanClient.fromEnv({
    KEYLEASE_NETWORK: args.network,
    KEYLEASE_RPC_URL: args.rpc,
    KEYLEASE_CONTRACT_ID: args.contract,
  }, undefined, {
    fee: args.fee,
    timeout: args.timeout,
    txPollIntervalMs: args.pollIntervalMs,
    logger,
  });
}

/**
 * Best-effort chmod 0600 for env files. Platforms without POSIX modes raise;
 * the command must still succeed there, so the error is swallowed.
 */
async function restrictEnvFile(
  path: string,
  chmodFile: (path: string, mode: number) => Promise<void>,
): Promise<void> {
  try {
    await chmodFile(path, 0o600);
  } catch {
    // Best effort: chmod is unsupported or denied on this platform/filesystem.
  }
}

function renderAcquireOutput(
  session: LeaseSession,
  io: CliIo,
  json: boolean,
  indexed?: boolean,
): void {
  if (json) {
    io.out(
      JSON.stringify(
        {
          service: session.service,
          lease_id: session.leaseId,
          consumer: session.consumer,
          calls: session.callsLimit,
          price_paid: session.pricePaid,
          price_per_call: session.pricePerCall,
          issued_at: session.issuedAt,
          expires_at: session.expiresAt,
          tx_hash: session.txHash,
          session_token: session.token,
          ...(indexed === undefined ? {} : { indexed }),
        },
        null,
        2,
      ),
    );
    return;
  }

  io.out(`Lease ${session.leaseId} acquired for service "${session.service}"`);
  io.out(`  consumer   : ${session.consumer}`);
  io.out(`  calls      : ${session.callsLimit} (prepaid into contract escrow)`);
  if (session.pricePaid !== undefined) io.out(`  price paid : ${session.pricePaid}`);
  if (session.pricePerCall !== undefined) io.out(`  price/call : ${session.pricePerCall}`);
  io.out(`  expires at : ${new Date(session.expiresAt * 1000).toISOString()}`);
  if (session.txHash) io.out(`  tx hash    : ${session.txHash}`);
  if (indexed !== undefined) io.out(`  indexed    : ${indexed ? 'yes' : 'no (timed out)'}`);
  io.out('');
  io.out(`  Authorization: Bearer ${session.token}`);
}

const INITIAL_INDEX_POLL_MS = 250;
const MAX_INDEX_POLL_MS = 4_000;

async function isLeaseVisibleInConsumerIndex(
  client: AcquireClient,
  consumerAddress: string,
  leaseId: string,
): Promise<boolean> {
  if (!client.getConsumerLeases) {
    throw new Error('contract client does not support getConsumerLeases');
  }
  const pageSize = DEFAULT_CONSUMER_LEASES_PAGE_SIZE;
  let start = 0;
  for (;;) {
    const page = await client.getConsumerLeases(consumerAddress, start, pageSize);
    if (page.includes(leaseId)) return true;
    if (page.length < pageSize) return false;
    start += page.length;
  }
}

async function waitForLeaseIndex(
  client: AcquireClient,
  consumerAddress: string,
  leaseId: string,
  timeoutMs: number,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  const startedAt = now();
  let delayMs = INITIAL_INDEX_POLL_MS;
  let sleptMs = 0;

  for (;;) {
    if (await isLeaseVisibleInConsumerIndex(client, consumerAddress, leaseId)) {
      return true;
    }
    const elapsedMs = Math.max(now() - startedAt, sleptMs);
    const remainingMs = timeoutMs - elapsedMs;
    if (remainingMs <= 0) {
      return false;
    }
    const waitMs = Math.min(delayMs, remainingMs);
    await sleep(waitMs);
    sleptMs += waitMs;
    delayMs = Math.min(delayMs * 2, MAX_INDEX_POLL_MS);
  }
}

interface DryRunSummary {
  service: string;
  calls: number;
  duration: number;
  price: number;
  expiresAt: number;
  consumer: string | undefined;
}

function renderDryRunOutput(summary: DryRunSummary, io: CliIo, json: boolean): void {
  if (json) {
    io.out(
      JSON.stringify(
        {
          dry_run: true,
          service: summary.service,
          calls: summary.calls,
          duration: summary.duration,
          price: summary.price,
          expires_at: summary.expiresAt,
          consumer: summary.consumer ?? null,
        },
        null,
        2,
      ),
    );
    return;
  }

  io.out(`Dry run: quote for ${summary.calls} calls on "${summary.service}" (nothing signed or submitted)`);
  io.out(`  service    : ${summary.service}`);
  io.out(`  calls      : ${summary.calls}`);
  io.out(`  duration   : ${summary.duration}s`);
  io.out(`  price      : ${summary.price} (token smallest units, quoted from keylease-core)`);
  if (summary.consumer !== undefined) io.out(`  consumer   : ${summary.consumer}`);
  io.out(`  expires at : ${new Date(summary.expiresAt * 1000).toISOString()} (if acquired now)`);
}

/**
 * `keylease acquire --service <id> --calls <count> --duration <secs> [--secret <key>]`
 *
 * Invokes `create_lease` on the keylease-core contract, then mints an ed25519-signed
 * session bearer token bound to `(lease_id, consumer)`. Appends the lease to the
 * service's lease list in the session store.
 *
 * Multiple acquisitions for the same service are supported and idempotent:
 *   - New lease: appended to the service's array
 *   - Same leaseId: replaced in-place (e.g., on retry or renewal with tx hash update)
 *   - env command: automatically selects newest unexpired lease
 * Invokes `create_lease` on `keylease-core`, then mints an ed25519-signed
 * session bearer token bound to `(lease_id, consumer)` that also carries the
 * `--service` id as its `service` claim.
 *
 * With `--dry-run` the price is read through `quote` instead: nothing is signed,
 * no lease is created, and no session is written to the local store.
 */
export async function acquireCommand(
  args: AcquireArgs,
  io: CliIo,
  deps: AcquireDeps = {},
): Promise<number> {
  const createClient: (a: AcquireArgs) => Pick<SorobanClient, 'createLease'> &
    Partial<Pick<SorobanClient, 'quote' | 'getLeaseState'>> =
    deps.createClient ?? ((a: AcquireArgs) => defaultCreateClient(a, deps.logger));
  const store = deps.store ?? fileSessionStore();
  const now = deps.now ?? (() => Date.now());
  const client = createClient(args);

  if (args.dryRun) {
    const consumer = args.secret === undefined ? undefined : parseConsumerSecret(args.secret);
    if (!client.quote) throw new Error('contract client does not support quote');
    const price = await client.quote(args.service, args.calls);
    if (!Number.isSafeInteger(price) || price <= 0) {
      throw new Error(`contract returned an invalid lease quote: ${price}`);
    }
    const expiresAt = Math.floor(now() / 1000) + args.duration;
    renderDryRunOutput(
      {
        service: args.service,
        calls: args.calls,
        duration: args.duration,
        price,
        expiresAt,
        consumer: consumer?.publicKey(),
      },
      io,
      args.json,
    );
    return 0;
  }

  const secret = await resolveConsumerSecret(args.secret, {
    readSecretFromStdin: deps.readSecretFromStdin,
  });
  const consumer = parseConsumerSecret(secret);

  const quotedPricePaid = client.quote ? await client.quote(args.service, args.calls) : undefined;
  if (
    quotedPricePaid !== undefined &&
    (!Number.isSafeInteger(quotedPricePaid) || quotedPricePaid <= 0)
  ) {
    throw new Error(`contract returned an invalid lease quote: ${quotedPricePaid}`);
  }

  const result: CreateLeaseResult = await client.createLease({
    service: args.service,
    calls: args.calls,
    duration: args.duration,
    consumer,
  });
  const chainState = client.getLeaseState
    ? await client.getLeaseState(result.leaseId)
    : undefined;
  const pricePaid = chainState?.pricePaid ?? quotedPricePaid ?? 0;
  if (
    chainState !== undefined &&
    quotedPricePaid !== undefined &&
    chainState.pricePaid !== quotedPricePaid
  ) {
    io.err(
      `warning: quoted ${quotedPricePaid}, but the lease escrowed ${chainState.pricePaid}; recording the on-chain amount`,
    );
  }

  const issuedAt = Math.floor(now() / 1000);
  const expiresAt = issuedAt + args.duration;
  // `args.service` is exactly the id `createLease` was invoked with, so the
  // claim names the service the on-chain lease was bought for.
  const token = mintSessionToken({
    leaseId: result.leaseId,
    consumerSecret: consumer.secret(),
    issuedAt,
    expiresAt,
    service: args.service,
  });

  const session: LeaseSession = {
    service: args.service,
    leaseId: result.leaseId,
    consumer: consumer.publicKey(),
    token,
    callsLimit: args.calls,
    pricePaid,
    pricePerCall: pricePaid / args.calls,
    issuedAt,
    expiresAt,
    txHash: result.txHash,
    network: args.network ?? 'testnet',
  };

  await store.save(session);

  if (!args.waitForIndex) {
    renderAcquireOutput(session, io, args.json);
    return 0;
  }

  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = args.indexTimeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS;
  const indexed = await waitForLeaseIndex(
    client,
    consumer.publicKey(),
    result.leaseId,
    timeoutMs,
    now,
    sleep,
  );
  renderAcquireOutput(session, io, args.json, indexed);
  if (!indexed) {
    io.err(
      `timed out waiting for lease ${result.leaseId} to appear in consumer leases index after ${timeoutMs}ms`,
    );
    return 1;
  }
  return 0;
}

/** The keys `keylease env` drops into the local `.env`. */
export function envEntriesFor(session: LeaseSession): Record<string, string> {
  return {
    KEYLEASE_SERVICE: session.service,
    KEYLEASE_LEASE_ID: session.leaseId,
    KEYLEASE_CONSUMER: session.consumer,
    KEYLEASE_SESSION_TOKEN: session.token,
    KEYLEASE_CALLS_LIMIT: String(session.callsLimit),
    KEYLEASE_ISSUED_AT: String(session.issuedAt),
    KEYLEASE_EXPIRES_AT: String(session.expiresAt),
  };
}

/** Every key `keylease env` manages; `keylease env --unset` removes exactly these. */
export const ENV_MANAGED_KEYS: readonly string[] = [
  'KEYLEASE_SERVICE',
  'KEYLEASE_LEASE_ID',
  'KEYLEASE_CONSUMER',
  'KEYLEASE_SESSION_TOKEN',
  'KEYLEASE_CALLS_LIMIT',
  'KEYLEASE_ISSUED_AT',
  'KEYLEASE_EXPIRES_AT',
];

/**
 * Removes assignments of `keys` from `.env` text, with or without an `export`
 * prefix. Comments, blank lines, line endings and every other variable are kept
 * verbatim. Returns the new text and the keys removed (each listed once).
 */
export function unsetEnv(
  existing: string,
  keys: readonly string[] = ENV_MANAGED_KEYS,
): { text: string; removed: string[] } {
  if (existing.length === 0) return { text: existing, removed: [] };
  const managed = new Set(keys);
  const removed = new Set<string>();
  const kept = existing.split('\n').filter((line) => {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    const key = match?.[1];
    if (key === undefined || !managed.has(key)) return true;
    removed.add(key);
    return false;
  });
  return { text: kept.join('\n'), removed: [...removed] };
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Copies the previous env file text to `<file>.bak` before a rewrite. The
 * backup holds the same bearer tokens as the original, so it is restricted to
 * 0600 as well (best effort where chmod is unsupported).
 */
async function backupEnvFile(
  path: string,
  contents: string,
  write: (path: string, contents: string) => Promise<void>,
  chmodFile: (path: string, mode: number) => Promise<void>,
): Promise<string> {
  const backupPath = `${path}${ENV_BACKUP_SUFFIX}`;
  await write(backupPath, contents);
  await restrictEnvFile(backupPath, chmodFile);
  return backupPath;
}

/** `keylease env --unset [--file .env]`: strips the managed keys from `file`. */
async function unsetEnvCommand(
  args: EnvArgs,
  io: CliIo,
  read: (path: string) => Promise<string>,
  write: (path: string, contents: string) => Promise<void>,
  chmodFile: (path: string, mode: number) => Promise<void>,
): Promise<number> {
  let existing: string;
  try {
    existing = await read(args.file);
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
    existing = '';
  }

  const { text, removed } = unsetEnv(existing);
  let backupPath: string | undefined;
  // Only rewrite when something changed, so a missing file is never created.
  if (removed.length > 0) {
    if (existing.length > 0) {
      backupPath = await backupEnvFile(args.file, existing, write, chmodFile);
    }
    await write(args.file, text);
  }

  if (args.json) {
    io.out(
      JSON.stringify(
        {
          file: args.file,
          removed,
          ...(backupPath === undefined ? {} : { backup: backupPath }),
        },
        null,
        2,
      ),
    );
  } else if (removed.length === 0) {
    io.out(`No KeyLease keys found in ${args.file}`);
  } else {
    io.out(`Removed ${removed.length} keys from ${args.file}`);
    io.out(`  ${removed.join(', ')}`);
    if (backupPath !== undefined) io.out(`  backup     : ${backupPath}`);
  }
  return 0;
}

/** Values made only of shell-safe characters are written without quotes. */
const ENV_BARE_VALUE = /^[A-Za-z0-9_.:@/-]+$/;

/**
 * Renders a value for a `.env` file meant to be sourced by a POSIX shell.
 *
 * Plain values stay bare for readability; anything that could be split, quoted
 * or expanded (`space`, `#`, `$`, `"`, `\\`, empty) is double-quoted with `\\`,
 * `"` and `$` escaped, so the shell reads back exactly the original value.
 */
export function quoteEnvValue(value: string): string {
  if (ENV_BARE_VALUE.test(value)) return value;
  return `"${value.replace(/[\\"$]/g, (char) => `\\${char}`)}"`;
}

export interface MergeEnvOptions {
  /** Emit `export KEY=value` for every managed assignment. */
  export?: boolean;
}

/**
 * Merges key/value pairs into existing `.env` text: unknown lines are kept
 * verbatim, previously set `KEY` are replaced in place, new keys appended.
 *
 * Existing entries keep their `export` prefix unless `options.export` is set,
 * in which case every managed assignment is rewritten with one.
 */
export function mergeEnv(
  existing: string,
  entries: Record<string, string>,
  options: MergeEnvOptions = {},
): string {
  const forceExport = options.export === true;
  const lines = existing.length > 0 ? existing.split('\n') : [];
  const emitted = new Set<string>();
  const out = lines.map((line) => {
    const match = /^(export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trimEnd());
    if (!match) return line;
    const exportPrefix = forceExport ? 'export ' : (match[1] ?? '');
    const key = match[2] as string;
    if (key in entries && !emitted.has(key)) {
      emitted.add(key);
      const rawValue = match[3] ?? '';
      const comment = !rawValue.trimStart().startsWith('"') ? /^(.*?)(\s+#.*)$/.exec(rawValue)?.[2] ?? '' : '';
      return `${exportPrefix}${key}=${quoteEnvValue(entries[key] as string)}${comment}`;
    }
    if (key in entries) return null; // drop duplicates
    return line;
  });

  // Drop the trailing blank line(s) of the original file before appending.
  while (out.length > 0 && out[out.length - 1] === '') {
    out.pop();
  }

  for (const [key, value] of Object.entries(entries)) {
    if (!emitted.has(key)) {
      emitted.add(key);
      out.push(`${forceExport ? 'export ' : ''}${key}=${quoteEnvValue(value)}`);
    }
  }

  const text = out.filter((line) => line !== null).join('\n').replace(/\n*$/, '\n');
  return text;
}

/**
 * `keylease env --service <id> [--file .env] [--lease <id>]`
 *
 * Writes the temporary session keys of a previously acquired lease into a local
 * `.env` file so shell tooling can pick them up. Selects the newest unexpired lease
 * by default, or explicit lease via --lease.
 *
 * With `--unset`, removes the KeyLease-managed keys from `file` instead
 * (see {@link unsetEnv}); a missing file is not an error and is not created.
 */
export async function envCommand(
  args: EnvArgs,
  io: CliIo,
  deps: EnvDeps = {},
): Promise<number> {
  const store = deps.store ?? fileSessionStore();
  const read = deps.readFile ?? ((path: string) => readFile(path, 'utf8'));
  const write =
    deps.writeFile ?? ((path: string, contents: string) => writeFile(path, contents, { mode: 0o600 }));
  const chmodFile = deps.chmod ?? ((path: string, mode: number) => chmod(path, mode));
  if (args.unset) {
    return unsetEnvCommand(args, io, read, write, chmodFile);
  }

  const now = deps.now ?? (() => Date.now());
  const currentSeconds = Math.floor(now() > 1e11 ? now() / 1000 : now());

  const rawSessions = await store.load();
  const allSessions = migrateSessionsV1ToV2(rawSessions);
  const sessions = allSessions[args.service];
  if (!sessions || sessions.length === 0) {
    io.err(`no lease found for service "${args.service}"`);
    io.err('run: keylease acquire --service <id> --calls <n> --duration <secs> --secret <key>');
    return 1;
  }

  const session = selectLease(sessions, currentSeconds, args.lease);
  if (!session) {
    io.err(`no valid lease found for service "${args.service}"`);
    if (args.lease) {
      io.err(`  (requested lease ${args.lease} not found or expired)`);
    } else {
      io.err(`  (all ${sessions.length} leases expired)`);
    }
    return 1;
  }

  const targetInfo = await stat(args.file).catch(() => null);
  if (targetInfo?.isDirectory()) {
    throw new CliError(
      `env target "${args.file}" is a directory, expected a file path`,
      'invalid_option',
    );
  }

  const entries = envEntriesFor(session);
  // Tighten permissions on the read path too, in case the file already exists
  // wider than 0600 before new secrets are merged into it.
  await restrictEnvFile(args.file, chmodFile);
  let existing = '';
  try {
    existing = await read(args.file);
  } catch {
    // A missing target starts from an empty file.
  }
  const merged = mergeEnv(existing, entries, { export: args.export === true });
  const unchanged = existing === merged;
  let backupPath: string | undefined;
  if (!unchanged) {
    await mkdir(dirname(args.file), { recursive: true });
    if (existing.length > 0) {
      backupPath = await backupEnvFile(args.file, existing, write, chmodFile);
    }
    await write(args.file, merged);
  }
  // Keep the permission check active even when the content is unchanged.
  await restrictEnvFile(args.file, chmodFile);

  const keys = Object.keys(entries);
  if (args.json) {
    io.out(
      JSON.stringify(
        {
          file: args.file,
          keys,
          changed: !unchanged,
          ...(backupPath === undefined ? {} : { backup: backupPath }),
        },
        null,
        2,
      ),
    );
  } else if (unchanged) {
    if (!args.quiet) io.out(`${args.file} unchanged`);
  } else {
    io.out(`Wrote ${keys.length} keys to ${args.file}`);
    io.out(`  ${keys.join(', ')}`);
    if (backupPath !== undefined) io.out(`  backup     : ${backupPath}`);
  }
  return 0;
}

/** The native XLM token has 7 decimal places (stroops). */
export const TOKEN_SMALLEST_UNITS_PER_XLM = 10_000_000;

/** Renders a token amount in smallest units as a trimmed XLM string. */
export function formatTokenAmount(smallestUnits: number): string {
  const xlm = smallestUnits / TOKEN_SMALLEST_UNITS_PER_XLM;
  const rendered = xlm.toFixed(7).replace(/\.?0+$/, '');
  return `${rendered === '' ? '0' : rendered} XLM`;
}

function defaultQuoteClient(args: QuoteArgs, logger?: Logger): QuoteClient {
  return SorobanClient.fromEnv({
    KEYLEASE_NETWORK: args.network,
    KEYLEASE_RPC_URL: args.rpc,
    KEYLEASE_CONTRACT_ID: args.contract,
  }, undefined, { logger });
}

interface QuoteAllEntry {
  service: string;
  calls: number;
  active: boolean;
  status: 'active' | 'inactive' | 'error';
  price?: number;
  amount?: string;
  error?: string;
}

interface QuoteAllError {
  service: string;
  error: string;
}

async function listAllServiceIds(client: QuoteClient, pageSize: number): Promise<string[]> {
  if (!client.listServices) {
    throw new Error('contract client does not support listServices');
  }
  const boundedPageSize = Math.max(1, Math.min(MAX_SERVICE_PAGE_SIZE, pageSize));
  const ids: string[] = [];
  const seen = new Set<string>();
  let start = 0;

  for (;;) {
    const page = await client.listServices(start, boundedPageSize);
    let added = 0;
    for (const id of page) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
        added += 1;
      }
    }
    if (page.length < boundedPageSize || added === 0) break;
    start += page.length;
  }

  return ids;
}

async function quoteAllCommand(
  args: QuoteArgs,
  io: CliIo,
  client: QuoteClient,
  pageSize: number,
): Promise<number> {
  const serviceIds = await listAllServiceIds(client, pageSize);

  if (serviceIds.length === 0) {
    if (args.json) {
      io.out(JSON.stringify({ calls: args.calls, asset: 'XLM', services: [], errors: [] }, null, 2));
    } else {
      io.out('No registered services found.');
    }
    return 0;
  }

  const entries: QuoteAllEntry[] = [];
  const errors: QuoteAllError[] = [];

  for (const serviceId of serviceIds) {
    try {
      let active = true;
      if (client.getService) {
        const info = await client.getService(serviceId);
        active = info.active;
      }
      if (!active) {
        entries.push({
          service: serviceId,
          calls: args.calls,
          active: false,
          status: 'inactive',
        });
        continue;
      }
      const price = await client.quote(serviceId, args.calls);
      entries.push({
        service: serviceId,
        calls: args.calls,
        active: true,
        status: 'active',
        price,
        amount: formatTokenAmount(price),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push({ service: serviceId, error: message });
      entries.push({
        service: serviceId,
        calls: args.calls,
        active: true,
        status: 'error',
        error: message,
      });
    }
  }

  if (args.json) {
    io.out(
      JSON.stringify(
        {
          calls: args.calls,
          asset: 'XLM',
          services: entries,
          errors,
        },
        null,
        2,
      ),
    );
  } else {
    io.out(`Quotes for ${args.calls} call${args.calls === 1 ? '' : 's'} per service:`);
    for (const entry of entries) {
      if (entry.status === 'inactive') {
        io.out(`  ${entry.service}: inactive (skipped)`);
      } else if (entry.status === 'error') {
        io.out(`  ${entry.service}: ERROR (${entry.error})`);
      } else {
        io.out(`  ${entry.service}: ${entry.price} (${entry.amount})`);
      }
    }
    if (errors.length > 0) {
      io.err(`Failed to quote ${errors.length} service${errors.length === 1 ? '' : 's'}:`);
      for (const failure of errors) {
        io.err(`  ${failure.service}: ${failure.error}`);
      }
    }
  }

  return errors.length > 0 ? 1 : 0;
}

/**
 * `keylease quote --service <id> --calls <n>` or `keylease quote --all [--calls <n>]`
 *
 * Simulates the contract's read-only `quote` view so callers can price a batch
 * before signing a `create_lease` transaction. Prices are token smallest units.
 */
export async function quoteCommand(
  args: QuoteArgs,
  io: CliIo,
  deps: QuoteDeps = {},
): Promise<number> {
  const createClient = deps.createClient ?? ((a: QuoteArgs) => defaultQuoteClient(a, deps.logger));
  const client = createClient(args);

  if (args.all) {
    return quoteAllCommand(args, io, client, deps.pageSize ?? DEFAULT_LIST_SERVICES_PAGE_SIZE);
  }

  if (!args.service) {
    throw new CliError('--service is required unless --all is specified', 'missing_option');
  }

  const price = await client.quote(args.service, args.calls);

  if (args.json) {
    io.out(
      JSON.stringify(
        { service: args.service, calls: args.calls, price, asset: 'XLM' },
        null,
        2,
      ),
    );
    return 0;
  }

  io.out(`Quote for ${args.calls} call${args.calls === 1 ? '' : 's'} on "${args.service}":`);
  io.out(`  price  : ${price} (token smallest units)`);
  io.out(`  amount : ${formatTokenAmount(price)}`);
  return 0;
}
