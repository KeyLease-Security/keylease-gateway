/**
 * `keylease whoami` — a one-shot report of the configuration a terminal is
 * using: resolved network, RPC URL, contract id, the consumer public key when
 * a secret is supplied, and the locally stored lease sessions.
 *
 * The network configuration is resolved exactly like the chain commands do
 * (`KEYLEASE_NETWORK`, `KEYLEASE_RPC_URL`, `KEYLEASE_CONTRACT_ID`, with flags
 * taking precedence), but a missing contract id is reported instead of
 * throwing, because diagnosing an unconfigured terminal is the point.
 */
import { stat, writeFile as writeFileToDisk } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { NETWORKS } from '../client/soroban.js';
import {
  CONFIG_FILE_NAME,
  DEFAULT_NETWORK,
  loadConfigFile,
  parseConfigFile,
  resolveConfigWithSources,
  type ConfigLayers,
  type ConfigSettingSource,
  type KeyleaseConfigFile,
} from '../config.js';
import {
  fileSessionStore,
  SessionStoreError,
  type LeaseSession,
  type NetworkArgs,
  type SessionStore,
} from './lease.js';
import { CliError } from '../errors.js';
import type { CliIo } from '../index.js';

export interface WhoamiArgs extends NetworkArgs {
  secret?: string | undefined;
  json: boolean;
}

export interface WhoamiEnv {
  KEYLEASE_NETWORK?: string | undefined;
  KEYLEASE_RPC_URL?: string | undefined;
  KEYLEASE_CONTRACT_ID?: string | undefined;
  KEYLEASE_CONTRACT?: string | undefined;
}

export interface WhoamiDeps {
  store?: SessionStore;
  env?: WhoamiEnv;
  now?: () => number;
}

export interface ResolvedWhoamiConfig {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string | null;
}

export class WhoamiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WhoamiConfigError';
  }
}

/** Resolves the network view without requiring a contract id. */
export function resolveWhoamiConfig(
  args: Pick<WhoamiArgs, 'network' | 'rpc' | 'contract'>,
  env: WhoamiEnv = process.env,
): ResolvedWhoamiConfig {
  const networkName = args.network ?? env.KEYLEASE_NETWORK ?? 'testnet';
  const network = NETWORKS[networkName];
  if (!network) {
    throw new WhoamiConfigError(
      `unknown network "${networkName}" (expected one of: ${Object.keys(NETWORKS).join(', ')})`,
    );
  }

  const contractId = args.contract ?? env.KEYLEASE_CONTRACT_ID ?? env.KEYLEASE_CONTRACT ?? null;
  if (contractId !== null && !StrKey.isValidContract(contractId)) {
    throw new WhoamiConfigError(`contract id "${contractId}" is not a valid contract address`);
  }

  return {
    network: network.name,
    rpcUrl: args.rpc ?? env.KEYLEASE_RPC_URL ?? network.rpcUrl,
    networkPassphrase: network.networkPassphrase,
    contractId,
  };
}

/** Derives the public key of `--secret` without ever exposing the seed. */
export function deriveConsumerPublicKey(secret: string): string {
  try {
    return Keypair.fromSecret(secret).publicKey();
  } catch {
    throw new WhoamiConfigError('--secret must be a valid Stellar secret seed (starts with "S")');
  }
}

interface SessionSummary {
  service: string;
  lease_id: string;
  expires_at: number;
}

function flattenSessions(sessions: Record<string, LeaseSession[]>): LeaseSession[] {
  return Object.values(sessions).flat();
}

function sessionSummaries(
  sessions: Record<string, LeaseSession[]>,
): SessionSummary[] {
  return flattenSessions(sessions)
    .map((session) => ({
      service: session.service,
      lease_id: session.leaseId,
      expires_at: session.expiresAt,
    }))
    .sort((left, right) => left.service.localeCompare(right.service));
}

function formatExpiry(expiresAt: number): string {
  const date = new Date(expiresAt * 1000);
  return Number.isNaN(date.getTime()) ? String(expiresAt) : date.toISOString();
}

async function loadSessions(store: SessionStore): Promise<Record<string, LeaseSession[]> | null> {
  try {
    return await store.load();
  } catch (error) {
    // A missing store simply means nothing has been acquired in this directory.
    if (error instanceof SessionStoreError && error.code === 'missing') return null;
    throw error;
  }
}

/** `keylease whoami [--secret <key>] [--network <name>] [--rpc <url>] [--contract <id>]` */
export async function whoamiCommand(
  args: WhoamiArgs,
  io: CliIo,
  deps: WhoamiDeps = {},
): Promise<number> {
  const config = resolveWhoamiConfig(args, deps.env ?? process.env);
  const consumer = args.secret === undefined ? null : deriveConsumerPublicKey(args.secret);
  const store = deps.store ?? fileSessionStore();
  const sessions = await loadSessions(store);

  if (args.json) {
    io.out(
      JSON.stringify(
        {
          network: config.network,
          rpc_url: config.rpcUrl,
          contract_id: config.contractId,
          consumer,
          sessions: sessions === null ? [] : sessionSummaries(sessions),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  io.out('KeyLease configuration');
  io.out(`  network   : ${config.network}`);
  io.out(`  rpc       : ${config.rpcUrl}`);
  io.out(`  contract  : ${config.contractId ?? '(unset: set KEYLEASE_CONTRACT_ID)'}`);
  io.out(`  consumer  : ${consumer ?? '(not supplied: pass --secret)'}`);

  const rows = sessions === null ? [] : sessionSummaries(sessions);
  if (rows.length === 0) {
    io.out('  sessions  : (none stored)');
  } else {
    io.out('  sessions  :');
    for (const row of rows) {
      io.out(`    ${row.service}  lease ${row.lease_id}  expires ${formatExpiry(row.expires_at)}`);
    }
  }
  return 0;
}


/** `keylease config` subcommands. */
export type ConfigAction = 'show' | 'init';

export interface ConfigArgs extends NetworkArgs {
  action: ConfigAction;
  service?: string | undefined;
  json: boolean;
  force: boolean;
}

export interface ConfigCommandDeps {
  /** Environment consulted for `KEYLEASE_*` values (default: `process.env`). */
  environment?: Record<string, string | undefined>;
  /** Pre-loaded `.keyleaserc.json` contents; loaded from `cwd` when absent. */
  file?: KeyleaseConfigFile;
  /** Explicit command-line flags for the flag layer. */
  flags?: ConfigLayers['flags'];
  /** Directory holding `.keyleaserc.json` (default: `process.cwd()`). */
  cwd?: string;
  /** Whether prompts may be shown (default: stdin and stdout are TTYs). */
  isInteractive?: () => boolean;
  /** Reads one answer; injected in tests. */
  ask?: (question: string) => Promise<string>;
  /** Writes the generated file; injected in tests. */
  writeFile?: (path: string, contents: string, options?: { flag?: 'w' | 'wx' }) => Promise<void>;
  /** Checks whether the target file exists; injected in tests. */
  exists?: (path: string) => Promise<boolean>;
}

function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

function sourceLabel(entry: ConfigSettingSource): string {
  if (entry.source === 'default' || entry.source === 'unset') return entry.source;
  return entry.detail === undefined ? entry.source : `${entry.source} (${entry.detail})`;
}

function renderTable(headers: string[], rows: string[][]): string[] {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index]?.length ?? 0)),
  );
  const render = (cells: string[]): string =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ').trimEnd();
  return [render(headers), ...rows.map(render)];
}

/**
 * `keylease config show [--json]` — prints each resolved setting and the layer
 * that supplied it, so precedence problems are visible without guessing.
 */
export async function configShowCommand(
  args: ConfigArgs,
  io: CliIo,
  deps: ConfigCommandDeps = {},
): Promise<number> {
  const file = deps.file ?? (await loadConfigFile(deps.cwd ?? process.cwd()));
  const flags = deps.flags ?? {
    network: args.network,
    rpc: args.rpc,
    contract: args.contract,
    service: args.service,
  };
  const report = resolveConfigWithSources({
    flags,
    env: deps.environment ?? process.env,
    file,
  });

  if (args.json) {
    const payload = Object.fromEntries(
      report.settings.map((entry) => [
        entry.key,
        {
          value: entry.value ?? null,
          source: entry.source,
          ...(entry.detail === undefined ? {} : { detail: entry.detail }),
        },
      ]),
    );
    io.out(JSON.stringify(payload, null, 2));
    return 0;
  }

  const rows = report.settings.map((entry) => [
    entry.key,
    entry.value ?? '(unset)',
    sourceLabel(entry),
  ]);
  for (const line of renderTable(['KEY', 'VALUE', 'SOURCE'], rows)) io.out(line);
  return 0;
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

async function defaultExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

async function askOptional(
  ask: (question: string) => Promise<string>,
  question: string,
): Promise<string | undefined> {
  const answer = (await ask(question)).trim();
  return answer.length === 0 ? undefined : answer;
}

/**
 * `keylease config init [--force]` — writes a starter `.keyleaserc.json` from
 * the supplied flags, prompting for missing values on an interactive terminal.
 * Only non-default keys are written and the result is validated with
 * {@link parseConfigFile} before it reaches disk.
 */
export async function configInitCommand(
  args: ConfigArgs,
  io: CliIo,
  deps: ConfigCommandDeps = {},
): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const path = join(cwd, CONFIG_FILE_NAME);
  const exists = deps.exists ?? defaultExists;

  if (!args.force && (await exists(path))) {
    throw new CliError(
      `${path} already exists; pass --force to overwrite it`,
      'config_exists',
    );
  }

  const flags = deps.flags ?? {
    network: args.network,
    rpc: args.rpc,
    contract: args.contract,
    service: args.service,
  };
  let network = flags.network;
  let rpc = flags.rpc;
  let contract = flags.contract;
  let service = flags.service;

  const interactive = deps.isInteractive ? deps.isInteractive() : defaultIsInteractive();
  if (interactive) {
    const ask = deps.ask ?? defaultAsk;
    if (network === undefined) {
      const answer = (await ask(`network (testnet|mainnet|local) [${DEFAULT_NETWORK}]: `)).trim();
      network = answer.length === 0 ? DEFAULT_NETWORK : answer;
    }
    if (rpc === undefined) rpc = await askOptional(ask, 'rpc URL (blank to skip): ');
    if (contract === undefined) contract = await askOptional(ask, 'contract id (blank to skip): ');
    if (service === undefined) service = await askOptional(ask, 'default service (blank to skip): ');
  }

  const networkName = network ?? DEFAULT_NETWORK;
  if (!Object.hasOwn(NETWORKS, networkName)) {
    throw new CliError(
      `unknown network "${networkName}" (expected one of: ${Object.keys(NETWORKS).join(', ')})`,
      'invalid_option',
    );
  }

  const config: KeyleaseConfigFile = {};
  if (networkName !== DEFAULT_NETWORK) config.network = networkName;
  if (rpc !== undefined && rpc !== NETWORKS[networkName]?.rpcUrl) config.rpc = rpc;
  if (contract !== undefined) config.contract = contract;
  if (service !== undefined) config.defaultService = service;

  const contents = `${JSON.stringify(config, null, 2)}\n`;
  parseConfigFile(contents, path);

  const write =
    deps.writeFile ??
    ((target: string, text: string, options?: { flag?: 'w' | 'wx' }) =>
      writeFileToDisk(target, text, { flag: options?.flag ?? 'w' }));
  try {
    await write(path, contents, { flag: args.force ? 'w' : 'wx' });
  } catch (error) {
    if (!args.force && errorCode(error) === 'EEXIST') {
      throw new CliError(
        `${path} already exists; pass --force to overwrite it`,
        'config_exists',
      );
    }
    throw error;
  }

  io.out(`Wrote ${path}`);
  const keys = Object.keys(config);
  io.out(keys.length === 0 ? '  (no non-default settings)' : `  ${keys.join(', ')}`);
  return 0;
}

/** Dispatches `keylease config show|init`. */
export async function configCommand(
  args: ConfigArgs,
  io: CliIo,
  deps: ConfigCommandDeps = {},
): Promise<number> {
  return args.action === 'show'
    ? configShowCommand(args, io, deps)
    : configInitCommand(args, io, deps);
}
