#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  acquireCommand,
  envCommand,
  quoteCommand,
  type AcquireArgs,
  type AcquireDeps,
  type EnvArgs,
  type EnvDeps,
  type NetworkArgs,
  type QuoteArgs,
  type QuoteDeps,
} from './commands/lease.js';
import { statusCommand, type StatusArgs, type StatusDeps } from './commands/status.js';
import {
  releaseCommand,
  revokeCommand,
  settleCommand,
  useCallCommand,
  type ReleaseArgs,
  type RevokeArgs,
  type RevokeDeps,
  type SettleArgs,
  type SettleDeps,
  type UseCallArgs,
  type UseCallDeps,
} from './commands/lifecycle.js';
import { whoamiCommand, type WhoamiArgs, type WhoamiDeps } from './commands/config.js';
import {
  sessionsCommand,
  type SessionsArgs,
  type SessionsDeps,
} from './commands/sessions.js';
import {
  completionsCommand,
  COMPLETION_SHELLS,
  isCompletionShell,
  type CompletionsArgs,
} from './commands/completions.js';
import {
  loadConfigFile,
  resolveConfig,
  type KeyleaseConfigFile,
  type ResolvedConfig,
} from './config.js';
import { CliError } from './errors.js';
import { renderError } from './error-renderer.js';
import { createDebugLogger, elapsedMs, noopLogger, redactUrl, type Logger } from './logger.js';
import { validateServiceId, TransactionInterruptedError } from './client/soroban.js';

export { CliError, redactToken } from './errors.js';

export const MAX_CALLS = 1_000_000;
export const MAX_DURATION = 31_536_000;

export const CLI_NAME = 'keylease';
export const CLI_VERSION = (await import('../package.json', { with: { type: 'json' } })).default.version as string;

/** Maximum lease duration in seconds (365 days). */
export const MAX_DURATION_SECONDS = 365 * 24 * 60 * 60;

/** Minimum lease duration in seconds; matches keylease-core's `MIN_LEASE_DURATION`. */
export const MIN_DURATION_SECONDS = 60;

export interface CliIo {
  out(line?: string): void;
  err(line?: string): void;
}

export type CommandName =
  | 'acquire'
  | 'quote'
  | 'env'
  | 'status'
  | 'settle'
  | 'revoke'
  | 'use-call'
  | 'release'
  | 'whoami'
  | 'sessions'
  | 'completions';

export type Invocation =
  | { command: 'help' }
  | { command: 'version' }
  | { command: 'acquire'; args: AcquireArgs }
  | { command: 'quote'; args: QuoteArgs }
  | { command: 'env'; args: EnvArgs }
  | { command: 'status'; args: StatusArgs }
  | { command: 'settle'; args: SettleArgs }
  | { command: 'revoke'; args: RevokeArgs }
  | { command: 'use-call'; args: UseCallArgs }
  | { command: 'release'; args: ReleaseArgs }
  | { command: 'whoami'; args: WhoamiArgs }
  | { command: 'sessions'; args: SessionsArgs }
  | { command: 'completions'; args: CompletionsArgs };

export interface RunDeps {
  acquire?: AcquireDeps;
  quote?: QuoteDeps;
  env?: EnvDeps;
  status?: StatusDeps;
  settle?: SettleDeps;
  revoke?: RevokeDeps;
  'use-call'?: UseCallDeps;
  release?: unknown;
  whoami?: WhoamiDeps;
  sessions?: SessionsDeps;
  /** Directory holding `.keyleaserc.json` (default: `process.cwd()`). */
  cwd?: string;
  /** Environment consulted for `KEYLEASE_*` config (default: `process.env`). */
  environment?: Record<string, string | undefined>;
  /** Pre-loaded `.keyleaserc.json` contents, skipping disk reads. */
  config?: KeyleaseConfigFile;
  /** Sink for `--verbose` debug lines (default: stderr). Unused without `--verbose`. */
  logger?: Logger;
}

const OPTION_SPEC = {
  service: { type: 'string' },
  calls: { type: 'string' },
  count: { type: 'string' },
  duration: { type: 'string' },
  secret: { type: 'string' },
  lease: { type: 'string', multiple: true },
  fee: { type: 'string' },
  timeout: { type: 'string' },
  token: { type: 'string' },
  network: { type: 'string' },
  rpc: { type: 'string' },
  contract: { type: 'string' },
  file: { type: 'string' },
  'dry-run': { type: 'boolean' },
  json: { type: 'boolean' },
  'check-chain': { type: 'boolean' },
  prune: { type: 'boolean' },
  verbose: { type: 'boolean' },
  quiet: { type: 'boolean' },
  all: { type: 'boolean' },
  unset: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

type ParsedOptions = {
  [K in keyof typeof OPTION_SPEC]?: (typeof OPTION_SPEC)[K] extends {
    type: 'string';
    multiple: true;
  }
    ? string[]
    : (typeof OPTION_SPEC)[K]['type'] extends 'string'
      ? string
      : boolean;
};

/** Levenshtein edit distance between two strings (case-insensitive). */
export function editDistance(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  const previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = previous[0]!;
    previous[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const saved = previous[j]!;
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      previous[j] = Math.min(
        previous[j]! + 1,
        previous[j - 1]! + 1,
        diagonal + cost,
      );
      diagonal = saved;
    }
  }
  return previous[right.length]!;
}

/**
 * Returns up to `max` candidates within `threshold` edits of `input`,
 * closest first. Ties keep the candidate order.
 */
export function closestSuggestions(
  input: string,
  candidates: readonly string[],
  threshold = 2,
  max = 2,
): string[] {
  return candidates
    .map((candidate, index) => ({ candidate, index, distance: editDistance(input, candidate) }))
    .filter((entry) => entry.distance <= threshold)
    .sort((a, b) => a.distance - b.distance || a.index - b.index)
    .slice(0, max)
    .map((entry) => entry.candidate);
}

function formatSuggestion(candidates: readonly string[]): string {
  if (candidates.length === 0) return '';
  const quoted = candidates.map((candidate) => `"${candidate}"`);
  return ` Did you mean ${quoted.join(' or ')}?`;
}

const KNOWN_COMMANDS = [
  'acquire',
  'quote',
  'env',
  'status',
  'settle',
  'revoke',
  'use-call',
  'release',
  'whoami',
  'sessions',
  'completions',
  'help',
  'version',
] as const;

function knownOptionNames(): string[] {
  return Object.keys(OPTION_SPEC).map((name) => `--${name}`);
}

function readOptions(args: string[]): { values: ParsedOptions; positionals: string[] } {
  try {
    const parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: OPTION_SPEC,
    });
    return { values: parsed.values as ParsedOptions, positionals: parsed.positionals };
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    const unknown = /Unknown option '([^']+)'/i.exec(message)?.[1];
    if (unknown !== undefined) {
      const suggestions = closestSuggestions(unknown, knownOptionNames());
      message += formatSuggestion(suggestions);
    }
    throw new CliError(message, 'parse_error');
  }
}

function requireString(values: ParsedOptions, name: keyof ParsedOptions): string {
  const raw = values[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CliError(`--${name} is required`, 'missing_option');
  }
  return value;
}

function optionalString(values: ParsedOptions, name: keyof ParsedOptions): string | undefined {
  const raw = values[name];
  if (Array.isArray(raw) && raw.length > 1) {
    throw new CliError(`--${name} may only be specified once here`, 'invalid_option');
  }
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CliError(`--${name} is required`, 'missing_option');
  }
  return value;
}

function requireLeaseIds(values: ParsedOptions): string[] {
  const raw = values.lease;
  if (raw === undefined) throw new CliError('--lease is required', 'missing_option');
  const valuesToSplit = Array.isArray(raw) ? raw : [raw];
  const leaseIds = valuesToSplit.flatMap((value) => value.split(',').map((id) => id.trim()));
  if (leaseIds.some((id) => id.length === 0)) {
    throw new CliError('--lease must contain non-empty lease IDs', 'invalid_option');
  }
  return [...new Set(leaseIds)];
}

function requirePositiveInt(values: ParsedOptions, name: keyof ParsedOptions): number {
  const raw = requireString(values, name);
  return parsePositiveInt(raw, name);
}

function optionalPositiveInt(values: ParsedOptions, name: keyof ParsedOptions): number | undefined {
  const raw = optionalString(values, name);
  return raw === undefined ? undefined : parsePositiveInt(raw, name);
}

function parsePositiveInt(raw: string, name: keyof ParsedOptions): number {
  if (!/^[0-9]+$/.test(raw)) {
    throw new CliError(`--${name} must be a positive integer, got "${raw}"`, 'invalid_option');
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new CliError(`--${name} must be a positive integer, got "${raw}"`, 'invalid_option');
  }
  return parsed;
}

function requireDuration(values: ParsedOptions): number {
  const duration = requirePositiveInt(values, 'duration');
  if (duration < MIN_DURATION_SECONDS) {
    throw new CliError(
      `--duration must be at least ${MIN_DURATION_SECONDS} seconds, got ${duration}`,
      'invalid_option',
    );
  }
  if (duration > MAX_DURATION_SECONDS) {
    throw new CliError(
      `--duration must not exceed ${MAX_DURATION_SECONDS} seconds (365 days), got ${duration}`,
      'invalid_option',
    );
  }
  return duration;
}

function validateRpcUrl(url: string): void {
  // Validate RPC URL at parse time to catch typos early
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CliError(`invalid --rpc URL "${url}": must be a valid URL`, 'invalid_option');
  }

  const scheme = parsed.protocol;
  if (scheme !== 'http:' && scheme !== 'https:') {
    throw new CliError(
      `invalid --rpc URL "${url}": scheme must be http: or https:, got ${scheme}`,
      'invalid_option',
    );
  }

  // Allow http: only for localhost/127.0.0.1
  if (scheme === 'http:') {
    const hostname = parsed.hostname;
    if (
      hostname !== 'localhost' &&
      hostname !== '127.0.0.1' &&
      hostname !== '::1' &&
      hostname !== '[::1]'
    ) {
      throw new CliError(
        `invalid --rpc URL "${url}": http: is only allowed for localhost, not ${hostname}`,
        'invalid_option',
      );
    }
  }
}

function networkArgs(values: ParsedOptions): {
  network?: string | undefined;
  rpc?: string | undefined;
  contract?: string | undefined;
} {
  const rpc = optionalString(values, 'rpc');
  if (rpc !== undefined) {
    validateRpcUrl(rpc);
  }
  
  return {
    network: optionalString(values, 'network'),
    rpc,
    contract: optionalString(values, 'contract'),
  };
}

function transactionArgs(values: ParsedOptions): {
  network?: string | undefined;
  rpc?: string | undefined;
  contract?: string | undefined;
  fee?: number | undefined;
  timeout?: number | undefined;
} {
  return {
    ...networkArgs(values),
    fee: optionalPositiveInt(values, 'fee'),
    timeout: optionalPositiveInt(values, 'timeout'),
  };
}

function ensureNoPositionals(positionals: string[]): void {
  const first = positionals[0];
  if (first !== undefined) {
    throw new CliError(`unexpected argument "${first}"`, 'unexpected_argument');
  }
}

export interface ParseOptions {
  /** Service id from `.keyleaserc.json` or `KEYLEASE_SERVICE` when `--service` is absent. */
  defaultService?: string | undefined;
}

/** Resolves `--service`, falling back to the configured default service. */
function serviceFrom(values: ParsedOptions, options: ParseOptions): string {
  const flag = optionalString(values, 'service');
  if (flag !== undefined) return flag;
  const fallback = options.defaultService;
  if (fallback !== undefined && fallback.length > 0) return fallback;
  throw new CliError(
    '--service is required (or set "defaultService" in .keyleaserc.json)',
    'missing_option',
  );
}

/**
 * Validates `--service` against the contract's documented length and charset
 * rules before any RPC or signing work is attempted. Mirrors
 * `validate_service_id` in keylease-core: 1-64 ASCII letters, digits, `-`,
 * `_` or `.`, with no whitespace. Values are never trimmed.
 */
function requireValidService(service: string | undefined): void {
  if (service === undefined || service.length === 0) return;
  try {
    validateServiceId(service);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError(`--service: ${message}`, 'invalid_option');
  }
}

/**
 * Turns a raw argv slice into a typed invocation. Pure and side-effect free so
 * CLI parameter parsing can be unit tested directly.
 */
export function parseArgv(argv: string[], options: ParseOptions = {}): Invocation {
  let normalized = argv;
  // --quiet is global and may appear before the command name.
  if (normalized[0] === '--quiet') {
    normalized = [...normalized.slice(1), '--quiet'];
  }
  const [rawCommand, ...rest] = normalized;

  if (rawCommand === undefined || rawCommand === 'help' || rawCommand === '--help' || rawCommand === '-h') {
    return { command: 'help' };
  }
  if (rawCommand === 'version' || rawCommand === '--version' || rawCommand === '-V') {
    return { command: 'version' };
  }

  const { values, positionals } = readOptions(rest);
  if (values.help === true) {
    return { command: 'help' };
  }

  switch (rawCommand) {
    case 'acquire': {
      ensureNoPositionals(positionals);
      const dryRun = values['dry-run'] === true;
      const secret = optionalString(values, 'secret');
      const duration = requireDuration(values);
      const calls = requirePositiveInt(values, 'calls');
      if (calls > MAX_CALLS) {
        throw new CliError(`--calls cannot exceed ${MAX_CALLS}, got ${calls}`, 'invalid_option');
      }
      if (duration > MAX_DURATION) {
        throw new CliError(
          `--duration cannot exceed ${MAX_DURATION} seconds (365 days), got ${duration}`,
          'invalid_option',
        );
      }
      const service = serviceFrom(values, options);
      requireValidService(service);
      const args: AcquireArgs = {
        ...transactionArgs(values),
        service,
        calls,
        duration,
        secret,
        dryRun,
        json: values.json === true,
        quiet: values.quiet === true,
      };
      return { command: 'acquire', args };
    }
    case 'quote': {
      ensureNoPositionals(positionals);
      const service = requireString(values, 'service');
      requireValidService(service);
      return {
        command: 'quote',
        args: {
          ...networkArgs(values),
          service,
          calls: requirePositiveInt(values, 'calls'),
          json: values.json === true,
        },
      };
    }
    case 'env': {
      ensureNoPositionals(positionals);
      const unset = values.unset === true;
      // --unset removes every KeyLease-managed key, so no service is needed.
      const service = unset
        ? (optionalString(values, 'service') ?? options.defaultService ?? '')
        : serviceFrom(values, options);
      if (service) requireValidService(service);
      const args: EnvArgs = {
        service,
        file: optionalString(values, 'file') ?? '.env',
        json: values.json === true,
        ...(values.quiet === true ? { quiet: true } : {}),
        ...(unset ? { unset: true } : {}),
      };
      return { command: 'env', args };
    }
    case 'status': {
      ensureNoPositionals(positionals);
      const args: StatusArgs = {
        ...networkArgs(values),
        lease: optionalString(values, 'lease'),
        token: optionalString(values, 'token'),
        checkChain: values['check-chain'] === true,
        json: values.json === true,
      };
      if (values.all === true) {
        if (args.lease || args.token || args.checkChain) {
          throw new CliError(
            '--all cannot be combined with --lease, --token or --check-chain',
            'invalid_option',
          );
        }
        return { command: 'status', args: { ...args, all: true } };
      }
      if (!args.lease && !args.token) {
        throw new CliError('status requires either --lease <id> or --token <session-token>', 'missing_option');
      }
      if (args.checkChain && !args.token) {
        throw new CliError('--check-chain requires --token <session-token>', 'invalid_option');
      }
      return { command: 'status', args };
    }
    case 'settle': {
      ensureNoPositionals(positionals);
      return {
        command: 'settle',
        args: {
          ...transactionArgs(values),
          lease: requireLeaseIds(values),
          secret: requireString(values, 'secret'),
          json: values.json === true,
        },
      };
    }
    case 'revoke': {
      ensureNoPositionals(positionals);
      return {
        command: 'revoke',
        args: {
          ...transactionArgs(values),
          lease: requireLeaseIds(values),
          secret: requireString(values, 'secret'),
          json: values.json === true,
        },
      };
    }
    case 'use-call': {
      ensureNoPositionals(positionals);
      return {
        command: 'use-call',
        args: {
          ...networkArgs(values),
          lease: requireString(values, 'lease'),
          count: requirePositiveInt(values, 'count'),
          secret: requireString(values, 'secret'),
          json: values.json === true,
        },
      };
    }
    case 'release': {
      ensureNoPositionals(positionals);
      return {
        command: 'release',
        args: {
          ...networkArgs(values),
          lease: requireString(values, 'lease'),
          secret: requireString(values, 'secret'),
          json: values.json === true,
        },
      };
    }
    case 'whoami': {
      ensureNoPositionals(positionals);
      return {
        command: 'whoami',
        args: {
          ...networkArgs(values),
          secret: optionalString(values, 'secret'),
          json: values.json === true,
        },
      };
    }
    case 'sessions': {
      ensureNoPositionals(positionals);
      return {
        command: 'sessions',
        args: { prune: values.prune === true, json: values.json === true },
      };
    }
    case 'completions': {
      const shell = positionals[0];
      if (shell === undefined) {
        throw new CliError(
          'completions requires a shell (supported: bash, zsh, fish)',
          'missing_option',
        );
      }
      if (positionals.length > 1) {
        throw new CliError(`unexpected argument "${positionals[1]}"`, 'unexpected_argument');
      }
      if (!isCompletionShell(shell)) {
        throw new CliError(
          `unsupported shell "${shell}" (supported: ${COMPLETION_SHELLS.join(', ')})`,
        );
      }
      return { command: 'completions', args: { shell } };
    }
    default: {
      const candidates = rawCommand.startsWith('-')
        ? knownOptionNames()
        : [...KNOWN_COMMANDS, ...knownOptionNames()];
      const suggestions = closestSuggestions(rawCommand, candidates);
      throw new CliError(
        `unknown command "${rawCommand}" (expected acquire, env, status, settle, revoke, release, sessions or completions)` +
          formatSuggestion(suggestions),
        'unknown_command',
      );
    }
  }
}

/** Maximum width (in columns) for wrapped help text. */
export const WRAP_WIDTH = 80;

/**
 * Pure wrapping helper with a configurable width.
 *
 * Splits `text` on whitespace (spaces and tabs) and rebuilds it into lines no
 * longer than `width` columns. Long tokens (e.g. long flag names) are never
 * split in the middle, so a single token longer than `width` may still emit an
 * overlong line rather than break a flag.
 */
export function wrapLines(text: string, width: number = WRAP_WIDTH): string[] {
  const lines: string[] = [];
  let current = '';
  for (const word of text.split(/\s+/)) {
    if (word.length === 0) continue;
    const next = current ? `${current} ${word}` : word;
    if (next.length <= width) {
      current = next;
    } else {
      if (current !== '') lines.push(current);
      current = word;
    }
  }
  if (current !== '') lines.push(current);
  return lines;
}

export function renderHelp(): string {
  const lines: string[] = [];
  const push = (line = ''): void => {
    lines.push(line);
  };

  push(`${CLI_NAME} ${CLI_VERSION} - Soroban lease manager for KeyLease gateways`);
  push('');
  push('Usage:');
  for (const usage of USAGE) {
    const wrapped = wrapLines(usage, WRAP_WIDTH - 4);
    push(`  ${wrapped[0]}`);
    for (const continuation of wrapped.slice(1)) push(`    ${continuation}`);
  }
  push('');

  push('Commands:');
  const COMMAND_DESCRIPTION_START = COMMAND_WIDTH + 3;
  const COMMAND_DESCRIPTION_WIDTH = WRAP_WIDTH - COMMAND_DESCRIPTION_START;
  for (const [name, description] of COMMANDS) {
    const wrapped = wrapLines(description, COMMAND_DESCRIPTION_WIDTH);
    push(`  ${name.padEnd(COMMAND_WIDTH)} ${wrapped[0]}`);
    for (const continuation of wrapped.slice(1)) {
      push(`${' '.repeat(COMMAND_DESCRIPTION_START)}${continuation}`);
    }
  }
  push('');

  push('Options:');
  for (const { flag, description } of OPTIONS) {
    const wrapped = wrapLines(description, OPTION_DESCRIPTION_WIDTH);
    push(`  ${flag.padEnd(FLAG_WIDTH)} ${wrapped[0]}`);
    for (const continuation of wrapped.slice(1)) {
      push(`${' '.repeat(OPTION_DESCRIPTION_START)}${continuation}`);
    }
  }
  push('');

  push('Error reference:');
  push('  Contract error codes (Error(n)), their causes and fixes:');
  push(
    '  https://github.com/KeyLease-Security/keylease-gateway/blob/main/docs/contract-errors.md',
  );
  push('');

  push('Configuration:');
  for (const line of wrapLines(
    '.keyleaserc.json in the working directory may set network, rpc, contract and defaultService. Precedence: flag > KEYLEASE_* environment > file > default.',
    WRAP_WIDTH,
  )) {
    push(`  ${line}`);
  }
  push('');

  return lines.join('\n');
}

const USAGE: readonly string[] = [
  `${CLI_NAME} acquire --service <id> --calls <count> --duration <secs> --secret <key> [--fee <stroops>] [--timeout <seconds>]`,
  `${CLI_NAME} env     --service <id> [--file <path>]`,
  `${CLI_NAME} env     --unset [--file <path>]`,
  `${CLI_NAME} status  --lease <id> | --token <session-token> [--check-chain] | --all`,
  `${CLI_NAME} settle  --lease <id>[,<id>...] [--lease <id> ...] --secret <key> [--fee <stroops>] [--timeout <seconds>]`,
  `${CLI_NAME} revoke  --lease <id>[,<id>...] [--lease <id> ...] --secret <key> [--fee <stroops>] [--timeout <seconds>]`,
  `${CLI_NAME} use-call --lease <id> --count <n> --secret <gateway-key> [--json]`,
  `${CLI_NAME} release --lease <id> --secret <key> [--json]`,
  `${CLI_NAME} whoami  [--secret <key>] [--json]`,
  `${CLI_NAME} sessions [--prune] [--json]`,
  `${CLI_NAME} completions <shell>`,
  `${CLI_NAME} help | --version`,
];

const COMMANDS: readonly [string, string][] = [
  ['acquire', 'Prepay a lease in keylease-core escrow and mint a session bearer token'],
  ['env', 'Write the temporary session keys of an acquired lease into a local .env'],
  ['status', 'Inspect an on-chain lease, or verify a session token offline'],
  ['settle', 'Settle an expired/exhausted lease: pay the provider, refund the consumer'],
  ['revoke', 'End a lease early and refund its unused calls'],
  ['use-call', 'Commit served calls on chain as the registered gateway'],
  ['release', 'Release an expired lease to claim the consumer refund'],
  ['whoami', 'Show the resolved network, contract, consumer key and stored leases'],
  ['sessions', 'List locally stored leases or prune expired entries'],
  ['completions', 'Print a bash, zsh or fish completion script'],
];

const COMMAND_WIDTH = Math.max(...COMMANDS.map(([name]) => name.length));

interface OptionRow {
  flag: string;
  description: string;
}

const OPTIONS: readonly OptionRow[] = [
  {
    flag: '--service <id>',
    description:
      'Service identifier the lease is scoped to (default: .keyleaserc.json); --service, --secret, --rpc and --contract reject empty values as missing',
  },
  {
    flag: '--calls <count>',
    description: 'Number of API calls the lease authorises',
  },
  {
    flag: '--duration <secs>',
    description: `Lease lifetime in seconds (min: ${MIN_DURATION_SECONDS}, max: ${MAX_DURATION_SECONDS} / 365 days)`,
  },
  {
    flag: '--secret <key>',
    description: 'Stellar secret seed (S...) of the consumer account',
  },
  {
    flag: '--lease <id>',
    description: 'On-chain lease id (repeatable or comma-separated for settle/revoke)',
  },
  {
    flag: '--fee <stroops>',
    description: 'Transaction inclusion fee in stroops (positive integer)',
  },
  {
    flag: '--timeout <seconds>',
    description: 'Transaction envelope timeout (positive integer; default: 60)',
  },
  {
    flag: '--dry-run',
    description: 'Quote the price of --calls without signing or submitting',
  },
  {
    flag: '--lease <id>',
    description: 'On-chain lease id (decimal u64)',
  },
  {
    flag: '--token <token>',
    description: 'Session bearer token to verify offline',
  },
  {
    flag: '--check-chain',
    description: 'Check the token\'s current lease over Soroban RPC',
  },
  {
    flag: '--all',
    description: 'Summarise usage of every stored unexpired lease (for "status")',
  },
  {
    flag: '--file <path>',
    description: 'Target env file for "env" (default: .env)',
  },
  {
    flag: '--unset',
    description: 'Remove the KeyLease session keys from the env file (for "env")',
  },
  {
    flag: '--network <name>',
    description: 'testnet | mainnet | local (default: testnet)',
  },
  {
    flag: '--rpc <url>',
    description: 'Soroban RPC endpoint override',
  },
  {
    flag: '--contract <id>',
    description: 'keylease-core contract id override',
  },
  {
    flag: '--prune',
    description: 'Remove expired sessions (for "sessions")',
  },
  {
    flag: '--json',
    description: 'Machine-readable JSON output',
  },
  {
    flag: '--quiet',
    description: 'Suppress human-readable success output (errors still go to stderr)',
  },
  {
    flag: '--verbose',
    description: 'Print debug diagnostics (network, RPC calls, polling) to stderr',
  },
  {
    flag: '-h, --help',
    description: 'Show this help',
  },
];

const FLAG_WIDTH = Math.max(...OPTIONS.map(({ flag }) => flag.length));
// 2-space indent + flag column + 1 gap space before the description.
const OPTION_DESCRIPTION_START = FLAG_WIDTH + 3;
const OPTION_DESCRIPTION_WIDTH = WRAP_WIDTH - OPTION_DESCRIPTION_START;

export const consoleIo: CliIo = {
  out(line = ''): void {
    process.stdout.write(`${line}\n`);
  },
  err(line = ''): void {
    process.stderr.write(`${line}\n`);
  },
};

const META_COMMANDS = new Set(['help', '--help', '-h', 'version', '--version', '-V']);

/** Commands that must work even if a checked-in config file is broken. */
function isMetaInvocation(argv: string[]): boolean {
  const command = argv[0];
  return command === undefined || META_COMMANDS.has(command);
}

interface InvocationFlags extends NetworkArgs {
  service?: string | undefined;
}

/** The network/service flags explicitly passed to `invocation`, if any. */
function invocationFlags(invocation: Invocation): InvocationFlags {
  if (!('args' in invocation)) return {};
  const args = invocation.args as Partial<InvocationFlags>;
  return {
    network: args.network,
    rpc: args.rpc,
    contract: args.contract,
    service: 'service' in invocation.args ? args.service : undefined,
  };
}

/** Applies resolved network settings to commands that talk to Soroban RPC. */
function withResolvedNetwork(invocation: Invocation, resolved: ResolvedConfig): Invocation {
  if (!('args' in invocation) || !('network' in invocation.args)) return invocation;
  return {
    ...invocation,
    args: {
      ...invocation.args,
      network: resolved.network,
      rpc: resolved.rpc,
      contract: resolved.contract,
    },
  } as Invocation;
}

/**
 * Detects whether --json flag is present in argv.
 * Used early to determine error rendering mode.
 */
function hasJsonFlag(argv: string[]): boolean {
  return argv.includes('--json');
}

/** Parses and dispatches a CLI invocation, returning a process exit code. */
export async function run(
  rawArgv: string[],
  baseIo: CliIo = consoleIo,
  deps: RunDeps = {},
): Promise<number> {
  // --verbose is global: accepted anywhere, even before the command name.
  const verbose = rawArgv.includes('--verbose');
  const argv = rawArgv.filter((arg) => arg !== '--verbose');
  // Debug lines go to stderr only, so stdout (including --json) is unchanged.
  const logger: Logger = verbose
    ? (deps.logger ?? createDebugLogger((line) => baseIo.err(line)))
    : noopLogger;
  const json = hasJsonFlag(argv);
  const quiet = argv.includes('--quiet');
  const io: CliIo = quiet ? { out: () => undefined, err: (line) => baseIo.err(line) } : baseIo;

  let invocation: Invocation;
  try {
    if (isMetaInvocation(argv)) {
      invocation = parseArgv(argv);
    } else {
      const env = deps.environment ?? process.env;
      const file = deps.config ?? (await loadConfigFile(deps.cwd ?? process.cwd()));
      const defaults = resolveConfig({ env, file });
      const parsed = parseArgv(argv, { defaultService: defaults.service });
      invocation = withResolvedNetwork(
        parsed,
        resolveConfig({ flags: invocationFlags(parsed), env, file }),
      );
    }
  } catch (error) {
    if (error instanceof CliError) {
      renderError(error, io, json);
      return error.exitCode;
    }
    throw error;
  }

  logger.debug(`command=${invocation.command}`);
  if ('args' in invocation && 'network' in invocation.args) {
    const { network, rpc, contract } = invocation.args;
    logger.debug(
      `config: network=${network ?? 'testnet'} rpc=${rpc === undefined ? '<network default>' : redactUrl(rpc)} contract=${contract ?? '<unset>'}`,
    );
  }
  const started = performance.now();

  try {
    switch (invocation.command) {
      case 'help':
        io.out(renderHelp());
        return 0;
      case 'version':
        io.out(`${CLI_NAME} ${CLI_VERSION}`);
        return 0;
      case 'acquire':
        return await acquireCommand(invocation.args, io, { logger, ...deps.acquire });
      case 'quote':
        return await quoteCommand(invocation.args, io, { logger, ...deps.quote });
      case 'env':
        return await envCommand(invocation.args, io, deps.env);
      case 'status':
        return await statusCommand(invocation.args, io, { logger, ...deps.status });
      case 'settle':
        return await settleCommand(invocation.args, io, { logger, ...deps.settle });
      case 'revoke':
        return await revokeCommand(invocation.args, io, { logger, ...deps.revoke });
      case 'use-call':
        return await useCallCommand(invocation.args, io, deps['use-call']);
      case 'release':
        return await releaseCommand(
          invocation.args,
          io,
          deps.release as Parameters<typeof releaseCommand>[2],
        );
      case 'whoami':
        return await whoamiCommand(invocation.args, io, deps.whoami);
      case 'sessions':
        return await sessionsCommand(invocation.args, io, deps.sessions);
      case 'completions':
        return await completionsCommand(invocation.args, io);
    }
  } catch (error) {
    if (error instanceof CliError) {
      renderError(error, io, json);
      return error.exitCode;
    }
    if (error instanceof TransactionInterruptedError) {
      io.err(
        `Transaction ${error.hash} was interrupted; check an explorer for its status`,
      );
      return 130;
    }
    renderError(error, io, json);
    return 1;
  } finally {
    logger.debug(`${invocation.command} finished in ${elapsedMs(started)}ms`);
  }
}

const entryPoint = process.argv[1];
if (entryPoint !== undefined && import.meta.url === pathToFileURL(entryPoint).href) {
  process.once('SIGINT', () => {
    process.exit(130);
  });
  void run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
