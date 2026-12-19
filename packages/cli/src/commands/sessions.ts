import {
  fileSessionStore,
  type LeaseSession,
  type SessionStore,
} from './lease.js';
import { CliError } from '../errors.js';
import type { CliIo } from '../index.js';

/** Version of the `keylease sessions --json` envelope. Bump only for breaking changes. */
export const SESSIONS_SCHEMA_VERSION = 1;

export interface SessionsArgs {
  prune: boolean;
  /** Stored lease ids to forget, across every service. */
  remove?: string[] | undefined;
  json: boolean;
}

export interface SessionsDeps {
  store?: SessionStore;
  now?: () => number;
}

interface SessionRow {
  service: string;
  lease_id: string;
  calls_limit: number;
  remaining_calls?: number;
  price_paid?: number;
  price_per_call?: number;
  expires_at: number;
  status: 'active' | 'expired';
}

/** Locale-independent text comparison so output order is stable on every machine. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareLeaseIds(left: string, right: string): number {
  if (/^[0-9]+$/.test(left) && /^[0-9]+$/.test(right)) {
    const a = BigInt(left);
    const b = BigInt(right);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return compareText(left, right);
}

function sessionRows(sessions: Record<string, LeaseSession[]>, now: number): SessionRow[] {
  return Object.values(sessions)
    .flat()
    .map((session): SessionRow => {
      const status: SessionRow['status'] = session.expiresAt > now ? 'active' : 'expired';
      const remainingCalls =
        session.callsUsed === undefined
          ? undefined
          : Math.max(0, session.callsLimit - session.callsUsed);
      return {
        service: session.service,
        lease_id: session.leaseId,
        calls_limit: session.callsLimit,
        ...(remainingCalls === undefined ? {} : { remaining_calls: remainingCalls }),
        ...(session.pricePaid === undefined ? {} : { price_paid: session.pricePaid }),
        ...(session.pricePerCall === undefined ? {} : { price_per_call: session.pricePerCall }),
        expires_at: session.expiresAt,
        status,
      };
    })
    .sort(
      (left, right) =>
        left.expires_at - right.expires_at ||
        compareLeaseIds(left.lease_id, right.lease_id) ||
        compareText(left.service, right.service),
    );
}

function formatExpiry(expiresAt: number): string {
  const date = new Date(expiresAt * 1000);
  return Number.isNaN(date.getTime()) ? String(expiresAt) : date.toISOString();
}

function renderSessionTable(rows: SessionRow[], io: CliIo): void {
  const headers = [
    'SERVICE',
    'LEASE ID',
    'CALLS',
    'REMAINING',
    'PRICE PAID',
    'PRICE/CALL',
    'EXPIRES AT',
    'STATUS',
  ];
  const values = rows.map((row) => [
    row.service,
    row.lease_id,
    String(row.calls_limit),
    row.remaining_calls === undefined ? '-' : String(row.remaining_calls),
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

/** Removes every matching lease id from every service of the store. */
async function removeSessions(
  args: SessionsArgs,
  sessions: Record<string, LeaseSession[]>,
  store: SessionStore,
  io: CliIo,
): Promise<number> {
  const requested = [...new Set(args.remove ?? [])];
  const remaining: Record<string, LeaseSession[]> = {};
  const removed: { service: string; lease_id: string }[] = [];
  const removedIds = new Set<string>();

  for (const [service, leases] of Object.entries(sessions)) {
    const kept = leases.filter((session) => {
      if (!requested.includes(session.leaseId)) return true;
      removed.push({ service, lease_id: session.leaseId });
      removedIds.add(session.leaseId);
      return false;
    });
    if (kept.length > 0) remaining[service] = kept;
  }
  const notFound = requested.filter((id) => !removedIds.has(id));

  // Only touch the store when something changed; saveAll holds the file lock.
  if (removed.length > 0) await store.saveAll(remaining);

  if (args.json) {
    io.out(JSON.stringify({ removed, not_found: notFound }, null, 2));
    return 0;
  }

  for (const entry of removed) {
    io.out(`Removed lease ${entry.lease_id} from service "${entry.service}".`);
  }
  for (const id of notFound) {
    io.out(`Lease ${id} was not found in the local session store.`);
  }
  return 0;
}

/** `keylease sessions [--prune] [--remove <id> ...] [--json]` */
export async function sessionsCommand(
  args: SessionsArgs,
  io: CliIo,
  deps: SessionsDeps = {},
): Promise<number> {
  if (args.prune && args.remove !== undefined && args.remove.length > 0) {
    throw new CliError('--prune cannot be combined with --remove', 'invalid_option');
  }

  const store = deps.store ?? fileSessionStore();
  const sessions = await store.load();
  const now = Math.floor((deps.now ?? Date.now)() / 1000);

  if (args.remove !== undefined && args.remove.length > 0) {
    return removeSessions(args, sessions, store, io);
  }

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
    io.out(
      JSON.stringify({ schemaVersion: SESSIONS_SCHEMA_VERSION, sessions: rows }, null, 2),
    );
  } else {
    renderSessionTable(rows, io);
  }
  return 0;
}
