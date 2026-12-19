import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileSessionStore, type LeaseSession } from './lease.js';
import { SESSIONS_SCHEMA_VERSION, sessionsCommand } from './sessions.js';
import { CliError, parseArgv, run, type CliIo } from '../index.js';

const NOW = 1_700_000_000;

function captureIo(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (line = '') => out.push(line),
      err: (line = '') => err.push(line),
    },
  };
}

function session(
  service: string,
  leaseId: string,
  expiresAt: number,
  overrides: Partial<LeaseSession> = {},
): LeaseSession {
  return {
    service,
    leaseId,
    consumer: 'GCONSUMER',
    token: 'kls1.payload.signature',
    callsLimit: 10,
    issuedAt: NOW - 10,
    expiresAt,
    txHash: null,
    network: 'testnet',
    ...overrides,
  };
}

describe('sessionsCommand', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'keylease-sessions-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('lists stored sessions in a table and supports the versioned JSON envelope', async () => {
    const store = fileSessionStore(dir);
    const priced = session('weather-api', 'lease-1', NOW + 60, {
      pricePaid: 10_000,
      pricePerCall: 1_000,
      callsUsed: 4,
    });
    await store.saveAll({
      'weather-api': priced,
      'maps-api': session('maps-api', 'lease-2', NOW - 1),
    });

    const table = captureIo();
    expect(
      await sessionsCommand({ prune: false, json: false }, table.io, {
        store,
        now: () => NOW * 1000,
      }),
    ).toBe(0);
    expect(table.out.join('\n')).toContain('SERVICE');
    expect(table.out.join('\n')).toContain('REMAINING');
    expect(table.out.join('\n')).toContain('weather-api');
    expect(table.out.join('\n')).toContain('lease-1');
    expect(table.out.join('\n')).toContain('10000');
    expect(table.out.join('\n')).toContain('1000');
    expect(table.out.join('\n')).toContain('active');
    expect(table.out.join('\n')).toContain('expired');

    const json = captureIo();
    await sessionsCommand({ prune: false, json: true }, json.io, {
      store,
      now: () => NOW * 1000,
    });
    expect(JSON.parse(json.out.join('\n'))).toEqual({
      schemaVersion: 1,
      sessions: [
        {
          service: 'maps-api',
          lease_id: 'lease-2',
          calls_limit: 10,
          expires_at: NOW - 1,
          status: 'expired',
        },
        {
          service: 'weather-api',
          lease_id: 'lease-1',
          calls_limit: 10,
          remaining_calls: 6,
          price_paid: 10_000,
          price_per_call: 1_000,
          expires_at: NOW + 60,
          status: 'active',
        },
      ],
    });
    expect(SESSIONS_SCHEMA_VERSION).toBe(1);
  });

  it('sorts sessions by expiry, then lease id, then service', async () => {
    const store = fileSessionStore(dir);
    await store.saveAll({
      'z-service': [
        session('z-service', '10', NOW + 60),
        session('z-service', '2', NOW + 60),
      ],
      'b-service': [session('b-service', '2', NOW + 60)],
      'a-service': [session('a-service', '9', NOW - 5)],
    });

    const json = captureIo();
    await sessionsCommand({ prune: false, json: true }, json.io, {
      store,
      now: () => NOW * 1000,
    });
    const parsed = JSON.parse(json.out.join('\n')) as {
      sessions: { service: string; lease_id: string; expires_at: number }[];
    };
    expect(parsed.sessions.map((row) => [row.expires_at, row.lease_id, row.service])).toEqual([
      [NOW - 5, '9', 'a-service'],
      [NOW + 60, '2', 'b-service'],
      [NOW + 60, '2', 'z-service'],
      [NOW + 60, '10', 'z-service'],
    ]);
  });

  it('prunes expired sessions and reports the removed count', async () => {
    const store = fileSessionStore(dir);
    await store.saveAll({
      'expired-api': [session('expired-api', 'lease-old', NOW)],
      'active-api': [session('active-api', 'lease-current', NOW + 60)],
    });
    const { io, out } = captureIo();

    expect(
      await sessionsCommand({ prune: true, json: false }, io, {
        store,
        now: () => NOW * 1000,
      }),
    ).toBe(0);

    expect(out).toEqual(['Pruned 1 expired session.']);
    await expect(store.load()).resolves.toEqual({
      'active-api': [session('active-api', 'lease-current', NOW + 60)],
    });
  });

  it('removes a lease id across services and reports it existed', async () => {
    const store = fileSessionStore(dir);
    await store.saveAll({
      'weather-api': [
        session('weather-api', 'lease-1', NOW + 60),
        session('weather-api', 'lease-2', NOW + 60),
      ],
      'maps-api': [session('maps-api', 'lease-1', NOW + 60)],
    });

    const human = captureIo();
    expect(
      await sessionsCommand({ prune: false, remove: ['lease-1'], json: false }, human.io, {
        store,
        now: () => NOW * 1000,
      }),
    ).toBe(0);
    expect(human.out.join('\n')).toContain('Removed lease lease-1 from service "weather-api"');
    expect(human.out.join('\n')).toContain('Removed lease lease-1 from service "maps-api"');

    await expect(store.load()).resolves.toEqual({
      'weather-api': [session('weather-api', 'lease-2', NOW + 60)],
    });

    const json = captureIo();
    expect(
      await sessionsCommand(
        { prune: false, remove: ['lease-1', 'ghost'], json: true },
        json.io,
        { store, now: () => NOW * 1000 },
      ),
    ).toBe(0);
    expect(JSON.parse(json.out.join('\n'))).toEqual({
      removed: [],
      not_found: ['lease-1', 'ghost'],
    });
  });

  it('reports a missing lease id without rewriting the store', async () => {
    const store = fileSessionStore(dir);
    await store.saveAll({
      'weather-api': [session('weather-api', 'lease-1', NOW + 60)],
    });
    const { io, out } = captureIo();

    expect(
      await sessionsCommand({ prune: false, remove: ['ghost'], json: false }, io, {
        store,
        now: () => NOW * 1000,
      }),
    ).toBe(0);
    expect(out).toEqual(['Lease ghost was not found in the local session store.']);
    await expect(store.load()).resolves.toEqual({
      'weather-api': [session('weather-api', 'lease-1', NOW + 60)],
    });
  });

  it('accepts repeated and comma-separated --remove ids without duplicates', () => {
    expect(
      parseArgv(['sessions', '--remove', 'lease-1', '--remove', 'lease-1,lease-2', '--json']),
    ).toEqual({
      command: 'sessions',
      args: { prune: false, remove: ['lease-1', 'lease-2'], json: true },
    });
    expect(() => parseArgv(['sessions', '--remove', 'lease-1', '--prune'])).toThrow(CliError);
    expect(() => parseArgv(['sessions', '--remove', 'a,,b'])).toThrow(/non-empty lease IDs/);
  });

  it('rejects combining --prune with --remove', async () => {
    const store = fileSessionStore(dir);
    await expect(
      sessionsCommand({ prune: true, remove: ['lease-1'], json: false }, captureIo().io, { store }),
    ).rejects.toMatchObject({ code: 'invalid_option' });
  });

  it('reports corrupt and missing stores without exposing a stack trace', async () => {
    const corruptDir = join(dir, 'corrupt');
    await mkdir(join(corruptDir, '.keylease'), { recursive: true });
    await writeFile(join(corruptDir, '.keylease', 'sessions.json'), '{broken');

    for (const [cwd, expected, guidance] of [
      [corruptDir, 'corrupt', 'Back up or repair'],
      [join(dir, 'missing'), 'missing', 'keylease acquire'],
    ]) {
      const { io, err } = captureIo();
      expect(
        await run(['sessions'], io, { sessions: { store: fileSessionStore(cwd) } }),
      ).toBe(1);
      expect(err.join('\n')).toContain(expected);
      expect(err.join('\n')).toContain(guidance);
      expect(err.join('\n')).not.toMatch(/\n\s+at\s/);

      const removing = captureIo();
      expect(
        await run(['sessions', '--remove', 'lease-1'], removing.io, {
          sessions: { store: fileSessionStore(cwd) },
        }),
      ).toBe(1);
      expect(removing.err.join('\n')).toContain(expected);
      expect(removing.err.join('\n')).not.toMatch(/\n\s+at\s/);
    }
  });
});
