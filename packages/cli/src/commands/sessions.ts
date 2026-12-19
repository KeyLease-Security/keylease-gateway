import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CliError } from '../errors.js';
import {
  fileSessionStore,
  SessionStoreError,
  type LeaseSession,
  type SessionStore,
} from './lease.js';
import type { CliIo } from '../index.js';

export const SESSION_EXPORT_VERSION = 1;
export const REDACTED_TOKEN = 'kls1.<redacted>';

export interface SessionsArgs {
  prune: boolean;
  json: boolean;
}

export interface SessionsDeps {
  store?: SessionStore;
  now?: () => number;
}

export interface ExportSessionsArgs {
  includeTokens: boolean;
  output?: string | undefined;
  json: boolean;
  /** Optional desired file mode (octal); values wider than 0o600 are refused. */
  mode?: number | undefined;
}

export interface ExportSessionsDeps {
  store?: SessionStore;
  now?: () => number;
  writeFile?: (path: string, contents: string, options: { mode: number }) => Promise<void>;
  stat?: (path: string) => Promise<{ mode: number }>;
  chmod?: (path: string, mode: number) => Promise<void>;
  mkdir?: (path: string, options: { recursive: true }) => Promise<string | undefined>;
}

export interface ImportSessionsArgs {
  file: string;
  replace: boolean;
  json: boolean;
}

export interface ImportSessionsDeps {
  store?: SessionStore;
  now?: () => number;
  readFile?: (path: string) => Promise<string>;
}

export interface SessionExportEnvelope {
  version: number;
  exportedAt: number;
  tokensIncluded: boolean;
  sessions: LeaseSession[];
}

interface SessionRow {
  service: string;
  lease_id: string;
  price_paid?: number;
  price_per_call?: number;
  expires_at: number;
  status: 'active' | 'expired';
}

function sessionRows(sessions: Record<string, LeaseSession[]>, now: number): SessionRow[] {
  return Object.values(sessions)
    .flat()
    .map((session): SessionRow => {
      const status: SessionRow['status'] = session.expiresAt > now ? 'active' : 'expired';
      return {
        service: session.service,
        lease_id: session.leaseId,
        ...(session.pricePaid === undefined ? {} : { price_paid: session.pricePaid }),
        ...(session.pricePerCall === undefined ? {} : { price_per_call: session.pricePerCall }),
        expires_at: session.expiresAt,
        status,
      };
    })
    .sort(
      (left, right) =>
        left.service.localeCompare(right.service) || left.lease_id.localeCompare(right.lease_id),
    );
}

function formatExpiry(expiresAt: number): string {
  const date = new Date(expiresAt * 1000);
  return Number.isNaN(date.getTime()) ? String(expiresAt) : date.toISOString();
}

function renderSessionTable(rows: SessionRow[], io: CliIo): void {
  const headers = ['SERVICE', 'LEASE ID', 'PRICE PAID', 'PRICE/CALL', 'EXPIRES AT', 'STATUS'];
  const values = rows.map((row) => [
    row.service,
    row.lease_id,
    row.price_paid === undefined ? '-' : String(row.price_paid),
    row.price_per_call === undefined ? '-' : String(row.price_per_call),
    formatExpiry(row.expires_at),
    row.status,
  ]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...values.map((row) => row[index]?.length ?? 0)),
  );
  const render = (cells: string[]) =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ').trimEnd();

  io.out(render(headers));
  for (const row of values) io.out(render(row));
  if (rows.length === 0) io.out('(no stored sessions)');
}

/** `keylease sessions [--prune] [--json]` */
export async function sessionsCommand(
  args: SessionsArgs,
  io: CliIo,
  deps: SessionsDeps = {},
): Promise<number> {
  const store = deps.store ?? fileSessionStore();
  const sessions = await store.load();
  const now = Math.floor((deps.now ?? Date.now)() / 1000);

  if (args.prune) {
    const remaining: Record<string, LeaseSession[]> = {};
    let removed = 0;
    for (const [service, leases] of Object.entries(sessions)) {
      const live = leases.filter((session) => session.expiresAt > now);
      removed += leases.length - live.length;
      if (live.length > 0) remaining[service] = live;
    }
    if (removed > 0) await store.saveAll(remaining);

    if (args.json) {
      io.out(JSON.stringify({ removed }, null, 2));
    } else {
      io.out(`Pruned ${removed} expired session${removed === 1 ? '' : 's'}.`);
    }
    return 0;
  }

  const rows = sessionRows(sessions, now);
  if (args.json) {
    io.out(JSON.stringify(rows, null, 2));
  } else {
    renderSessionTable(rows, io);
  }
  return 0;
}

function isPermissionsWiderThan0600(mode: number): boolean {
  return (mode & 0o077) !== 0;
}

function formatOctalMode(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
}

function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

/** `keylease export-sessions [--include-tokens] [--output <path>] [--json]` */
export async function exportSessionsCommand(
  args: ExportSessionsArgs,
  io: CliIo,
  deps: ExportSessionsDeps = {},
): Promise<number> {
  const requestedMode = args.mode ?? 0o600;
  if (isPermissionsWiderThan0600(requestedMode)) {
    throw new CliError(
      `refusing to write exported sessions with permissions ${formatOctalMode(requestedMode)} wider than 0600`,
      'unsafe_permissions',
      1,
    );
  }

  const store = deps.store ?? fileSessionStore();
  const sessionsByService = await store.load();
  const now = Math.floor((deps.now ?? Date.now)() / 1000);

  if (args.includeTokens) {
    io.err('warning: --include-tokens includes raw bearer tokens in the export; handle securely');
  }

  const nonExpired = Object.values(sessionsByService)
    .flat()
    .filter((session) => session.expiresAt > now)
    .sort(
      (left, right) =>
        left.service.localeCompare(right.service) || left.leaseId.localeCompare(right.leaseId),
    )
    .map(
      (session): LeaseSession => ({
        ...session,
        token: args.includeTokens ? session.token : REDACTED_TOKEN,
      }),
    );

  const envelope: SessionExportEnvelope = {
    version: SESSION_EXPORT_VERSION,
    exportedAt: now,
    tokensIncluded: args.includeTokens,
    sessions: nonExpired,
  };
  const serialized = `${JSON.stringify(envelope, null, 2)}\n`;

  if (args.output === undefined) {
    io.out(JSON.stringify(envelope, null, 2));
    return 0;
  }

  const statFn = deps.stat ?? ((path: string) => stat(path));
  const checkPosixMode = deps.stat !== undefined || process.platform !== 'win32';

  try {
    const existingInfo = await statFn(args.output);
    if (checkPosixMode && isPermissionsWiderThan0600(existingInfo.mode)) {
      throw new CliError(
        `refusing to overwrite ${args.output}: existing permissions ${formatOctalMode(existingInfo.mode)} are wider than 0600`,
        'unsafe_permissions',
        1,
      );
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (errorCode(error) !== 'ENOENT') {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CliError(`cannot inspect output path ${args.output}: ${detail}`, 'io_error', 1);
    }
  }

  const mkdirFn = deps.mkdir ?? ((path: string, options: { recursive: true }) => mkdir(path, options));
  const writeFn =
    deps.writeFile ??
    ((path: string, contents: string, options: { mode: number }) => writeFile(path, contents, options));
  const chmodFn = deps.chmod ?? ((path: string, mode: number) => chmod(path, mode));

  await mkdirFn(dirname(args.output), { recursive: true });
  await writeFn(args.output, serialized, { mode: requestedMode });
  try {
    await chmodFn(args.output, requestedMode);
  } catch {
    // Best-effort on platforms/filesystems without POSIX chmod support.
  }

  if (checkPosixMode) {
    const writtenInfo = await statFn(args.output).catch(() => null);
    if (writtenInfo && isPermissionsWiderThan0600(writtenInfo.mode)) {
      throw new CliError(
        `written file ${args.output} has permissions ${formatOctalMode(writtenInfo.mode)} wider than 0600`,
        'unsafe_permissions',
        1,
      );
    }
  }

  if (args.json) {
    io.out(
      JSON.stringify(
        {
          output: args.output,
          count: nonExpired.length,
          tokensIncluded: args.includeTokens,
        },
        null,
        2,
      ),
    );
  } else {
    io.out(
      `Exported ${nonExpired.length} non-expired session${nonExpired.length === 1 ? '' : 's'} to ${args.output}`,
    );
  }
  return 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireNonEmptyString(obj: Record<string, unknown>, field: string, label: string): string {
  const value = obj[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CliError(`${label}: "${field}" must be a non-empty string`, 'invalid_import', 1);
  }
  return value;
}

function requireFiniteNumber(
  obj: Record<string, unknown>,
  field: string,
  label: string,
  predicate: (n: number) => boolean,
  requirement: string,
): number {
  const value = obj[field];
  if (typeof value !== 'number' || !Number.isFinite(value) || !predicate(value)) {
    throw new CliError(`${label}: "${field}" must be ${requirement}`, 'invalid_import', 1);
  }
  return value;
}

function validateImportedSession(raw: unknown, index: number): LeaseSession {
  const label = `sessions[${index}]`;
  if (!isPlainObject(raw)) {
    throw new CliError(`${label} must be a JSON object`, 'invalid_import', 1);
  }

  const service = requireNonEmptyString(raw, 'service', label);
  const leaseId = requireNonEmptyString(raw, 'leaseId', label);
  const consumer = requireNonEmptyString(raw, 'consumer', label);
  const token = requireNonEmptyString(raw, 'token', label);
  const callsLimit = requireFiniteNumber(
    raw,
    'callsLimit',
    label,
    (n) => Number.isInteger(n) && n > 0,
    'a positive integer',
  );
  const issuedAt = requireFiniteNumber(
    raw,
    'issuedAt',
    label,
    (n) => n >= 0,
    'a non-negative finite number',
  );
  const expiresAt = requireFiniteNumber(
    raw,
    'expiresAt',
    label,
    (n) => n > 0,
    'a positive finite number',
  );
  const txHash = raw['txHash'];
  if (txHash !== null && typeof txHash !== 'string') {
    throw new CliError(`${label}: "txHash" must be a string or null`, 'invalid_import', 1);
  }
  const network = requireNonEmptyString(raw, 'network', label);

  let pricePaid: number | undefined;
  if (raw['pricePaid'] !== undefined) {
    pricePaid = requireFiniteNumber(
      raw,
      'pricePaid',
      label,
      (n) => n >= 0,
      'a non-negative finite number',
    );
  }

  let pricePerCall: number | undefined;
  if (raw['pricePerCall'] !== undefined) {
    pricePerCall = requireFiniteNumber(
      raw,
      'pricePerCall',
      label,
      (n) => n >= 0,
      'a non-negative finite number',
    );
  }

  return {
    service,
    leaseId,
    consumer,
    token,
    callsLimit,
    ...(pricePaid === undefined ? {} : { pricePaid }),
    ...(pricePerCall === undefined ? {} : { pricePerCall }),
    issuedAt,
    expiresAt,
    txHash,
    network,
  };
}

/** Validates and decodes an exported sessions JSON envelope. */
export function parseExportEnvelope(rawText: string): SessionExportEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(`malformed export JSON: ${detail}`, 'invalid_import', 1);
  }

  if (!isPlainObject(parsed)) {
    throw new CliError('export envelope must be a JSON object', 'invalid_import', 1);
  }

  if (parsed['version'] !== SESSION_EXPORT_VERSION) {
    throw new CliError(
      `unsupported export envelope version: expected ${SESSION_EXPORT_VERSION}, got ${String(parsed['version'])}`,
      'invalid_import',
      1,
    );
  }

  const exportedAt = requireFiniteNumber(
    parsed,
    'exportedAt',
    'export envelope',
    (n) => n >= 0,
    'a non-negative finite number',
  );

  if (typeof parsed['tokensIncluded'] !== 'boolean') {
    throw new CliError(
      'export envelope: "tokensIncluded" must be a boolean',
      'invalid_import',
      1,
    );
  }

  const rawSessions = parsed['sessions'];
  if (!Array.isArray(rawSessions)) {
    throw new CliError('export envelope: "sessions" must be an array', 'invalid_import', 1);
  }

  const sessions = rawSessions.map((entry, index) => validateImportedSession(entry, index));
  const seenLeaseIds = new Set<string>();
  for (const session of sessions) {
    if (seenLeaseIds.has(session.leaseId)) {
      throw new CliError(
        `duplicate lease id "${session.leaseId}" inside import file`,
        'duplicate_lease',
        1,
      );
    }
    seenLeaseIds.add(session.leaseId);
  }

  return {
    version: SESSION_EXPORT_VERSION,
    exportedAt,
    tokensIncluded: parsed['tokensIncluded'],
    sessions,
  };
}

/** `keylease import-sessions --file <path> [--replace] [--json]` */
export async function importSessionsCommand(
  args: ImportSessionsArgs,
  io: CliIo,
  deps: ImportSessionsDeps = {},
): Promise<number> {
  const readFn = deps.readFile ?? ((path: string) => readFile(path, 'utf8'));
  let rawText: string;
  try {
    rawText = await readFn(args.file);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(`cannot read import file "${args.file}": ${detail}`, 'io_error', 1);
  }

  const envelope = parseExportEnvelope(rawText);
  const now = Math.floor((deps.now ?? Date.now)() / 1000);
  const store = deps.store ?? fileSessionStore();

  let existing: Record<string, LeaseSession[]>;
  try {
    existing = await store.load();
  } catch (error) {
    if (error instanceof SessionStoreError && error.code === 'missing') {
      existing = {};
    } else {
      throw error;
    }
  }

  const existingLeaseIds = new Set<string>();
  for (const list of Object.values(existing)) {
    for (const session of list) {
      existingLeaseIds.add(session.leaseId);
    }
  }

  const activeImports: LeaseSession[] = [];
  let skippedExpired = 0;
  for (const session of envelope.sessions) {
    if (session.expiresAt <= now) {
      skippedExpired += 1;
      continue;
    }
    if (!args.replace && existingLeaseIds.has(session.leaseId)) {
      throw new CliError(
        `lease id "${session.leaseId}" already exists in the session store; pass --replace to overwrite`,
        'duplicate_lease',
        1,
      );
    }
    activeImports.push(session);
  }

  const merged: Record<string, LeaseSession[]> = {};
  for (const [service, list] of Object.entries(existing)) {
    merged[service] = [...list];
  }

  let imported = 0;
  let replaced = 0;
  for (const incoming of activeImports) {
    let foundExisting = false;
    for (const [service, list] of Object.entries(merged)) {
      const idx = list.findIndex((item) => item.leaseId === incoming.leaseId);
      if (idx >= 0) {
        foundExisting = true;
        if (service === incoming.service) {
          list[idx] = incoming;
        } else {
          list.splice(idx, 1);
          if (list.length === 0) delete merged[service];
          merged[incoming.service] = [...(merged[incoming.service] ?? []), incoming];
        }
        replaced += 1;
        break;
      }
    }
    if (!foundExisting) {
      merged[incoming.service] = [...(merged[incoming.service] ?? []), incoming];
      imported += 1;
    }
  }

  if (imported > 0 || replaced > 0) {
    await store.saveAll(merged);
  }

  const summary = {
    imported,
    replaced,
    skippedExpired,
    total: envelope.sessions.length,
  };

  if (args.json) {
    io.out(JSON.stringify(summary, null, 2));
  } else {
    io.out(
      `Imported ${imported} session${imported === 1 ? '' : 's'}, replaced ${replaced}, skipped ${skippedExpired} expired.`,
    );
  }
  return 0;
}
