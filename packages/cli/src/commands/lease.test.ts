import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireCommand,
  ENV_MANAGED_KEYS,
  envCommand,
  envEntriesFor,
  fileSessionStore,
  formatTokenAmount,
  mergeEnv,
  parseConsumerSecret,
  resolveConsumerSecret,
  quoteCommand,
  selectLease,
  quoteEnvValue,
  SessionStoreError,
  unsetEnv,
  type LeaseSession,
} from './lease.js';
import { ContractCallError } from '../client/soroban.js';
import { verifySessionToken } from '../token.js';
import type { CliIo } from '../index.js';

const NOW_MS = 1_700_000_000_000;
const NOW = NOW_MS / 1000;
const consumer = Keypair.random();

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

/**
 * Minimal POSIX-shell reader for the `KEY=VALUE` lines `mergeEnv` writes:
 * bare words are read literally, double-quoted values honour the `\\`, `\"`
 * and `\$` escapes. Enough to prove the file survives `source`.
 */
function parseSourcedEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    if (line.length === 0 || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq);
    const raw = line.slice(eq + 1);
    if (!raw.startsWith('"')) {
      env[key] = raw;
      continue;
    }
    let value = '';
    let closed = false;
    for (let i = 1; i < raw.length; i += 1) {
      const char = raw[i] as string;
      if (char === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1] as string;
        if (next === '\\' || next === '"' || next === '$') {
          value += next;
          i += 1;
          continue;
        }
      }
      if (char === '"') {
        closed = true;
        break;
      }
      value += char;
    }
    if (!closed) throw new Error(`unterminated quoted value on line: ${line}`);
    env[key] = value;
  }
  return env;
}

function memoryStore(initial: Record<string, LeaseSession[]> = {}) {
  const sessions: Record<string, LeaseSession[]> = { ...initial };
  return {
    sessions,
    load: async () => sessions,
    save: async (session: LeaseSession) => {
      if (!sessions[session.service]) {
        sessions[session.service] = [];
      }
      const list = sessions[session.service]!;
      const idx = list.findIndex((s) => s.leaseId === session.leaseId);
      if (idx >= 0) {
        list[idx] = session;
      } else {
        list.push(session);
      }
    },
    saveAll: async (next: Record<string, LeaseSession[]>) => {
      for (const service of Object.keys(sessions)) delete sessions[service];
      Object.assign(sessions, next);
    },
  };
}

function session(overrides: Partial<LeaseSession> = {}): LeaseSession {
  return {
    service: 'weather-api',
    leaseId: '42',
    consumer: consumer.publicKey(),
    token: 'kls1.abc.def',
    callsLimit: 3,
    issuedAt: NOW,
    expiresAt: NOW + 600,
    txHash: null,
    network: 'testnet',
    ...overrides,
  };
}

describe('parseConsumerSecret', () => {
  it('accepts a valid stellar secret seed', () => {
    expect(parseConsumerSecret(consumer.secret()).publicKey()).toBe(consumer.publicKey());
  });

  it('rejects anything else', () => {
    expect(() => parseConsumerSecret('password')).toThrow(/Stellar secret seed/);
  });
});

describe('resolveConsumerSecret', () => {
  const secret = consumer.secret();

  afterEach(() => {
    delete process.env['KEYLEASE_SECRET'];
    vi.clearAllMocks();
  });

  it('returns the flag value if provided (not "-")', async () => {
    const result = await resolveConsumerSecret(secret);
    expect(result).toBe(secret);
  });

  it('returns the env var if flag is not provided', async () => {
    process.env['KEYLEASE_SECRET'] = secret;
    const result = await resolveConsumerSecret(undefined);
    expect(result).toBe(secret);
  });

  it('prefers flag over env var when both provided', async () => {
    process.env['KEYLEASE_SECRET'] = 'env-secret';
    const result = await resolveConsumerSecret(secret);
    expect(result).toBe(secret);
  });

  it('reads from stdin if flag is "-" (ignoring env var)', async () => {
    process.env['KEYLEASE_SECRET'] = 'env-secret';
    const mockReadStdin = vi.fn().mockResolvedValue(secret);
    const result = await resolveConsumerSecret('-', { readSecretFromStdin: mockReadStdin });
    expect(result).toBe(secret);
    expect(mockReadStdin).toHaveBeenCalledOnce();
  });

  it('reads from stdin if neither flag nor env var provided', async () => {
    delete process.env['KEYLEASE_SECRET'];
    const mockReadStdin = vi.fn().mockResolvedValue(secret);
    const result = await resolveConsumerSecret(undefined, { readSecretFromStdin: mockReadStdin });
    expect(result).toBe(secret);
    expect(mockReadStdin).toHaveBeenCalledOnce();
  });

  it('prefers env var over stdin when flag not provided', async () => {
    process.env['KEYLEASE_SECRET'] = secret;
    const mockReadStdin = vi.fn();
    const result = await resolveConsumerSecret(undefined, { readSecretFromStdin: mockReadStdin });
    expect(result).toBe(secret);
    expect(mockReadStdin).not.toHaveBeenCalled();
  });

  it('prefers flag over stdin even when env var is set', async () => {
    process.env['KEYLEASE_SECRET'] = 'env-secret';
    const mockReadStdin = vi.fn();
    const result = await resolveConsumerSecret(secret, { readSecretFromStdin: mockReadStdin });
    expect(result).toBe(secret);
    expect(mockReadStdin).not.toHaveBeenCalled();
  });
});


describe('acquireCommand', () => {
  it('invokes create_lease and mints a verifiable session token', async () => {
    const store = memoryStore();
    const { io, out } = captureIo();
    const calls: Array<Record<string, unknown>> = [];

    const code = await acquireCommand(
      {
        service: 'weather-api',
        calls: 7,
        duration: 600,
        secret: consumer.secret(),
        dryRun: false,
        json: false,
      },
      io,
      {
        now: () => NOW_MS,
        store,
        createClient: () => ({
          quote: async () => 7_000,
          createLease: async (params) => {
            calls.push({
              service: params.service,
              calls: params.calls,
              duration: params.duration,
              consumer: params.consumer.publicKey(),
            });
            return { leaseId: 'lease-xyz', txHash: 'aaaa1111' };
          },
          getLeaseState: async () => ({
            leaseId: 'lease-xyz',
            service: 'weather-api',
            provider: 'GPROVIDER',
            consumer: consumer.publicKey(),
            callsLimit: 7,
            callsUsed: 0,
            expiresAt: NOW + 600,
            active: true,
            settled: false,
            pricePaid: 7_000,
          }),
        }),
      },
    );

    expect(code).toBe(0);
    expect(calls).toEqual([
      { service: 'weather-api', calls: 7, duration: 600, consumer: consumer.publicKey() },
    ]);

    const sessions = store.sessions['weather-api'];
    expect(sessions).toHaveLength(1);
    const session = sessions[0];
    expect(session.leaseId).toBe('lease-xyz');
    expect(session.consumer).toBe(consumer.publicKey());
    expect(session.expiresAt).toBe(NOW + 600);
    expect(session.pricePaid).toBe(7_000);
    expect(session.pricePerCall).toBe(1_000);

    const payload = verifySessionToken(session.token, { now: NOW + 1 });
    expect(payload.lease_id).toBe('lease-xyz');
    expect(payload.consumer).toBe(consumer.publicKey());
    expect(out.join('\n')).toContain('Bearer kls1.');
  });

  it('appends new leases to existing service leases', async () => {
    const store = memoryStore({
      'weather-api': [
        {
          service: 'weather-api',
          leaseId: 'lease-old',
          consumer: consumer.publicKey(),
          token: 'kls1.old.token',
          callsLimit: 5,
          issuedAt: NOW - 100,
          expiresAt: NOW + 500,
          txHash: null,
          network: 'testnet',
        },
      ],
    });
    const { io } = captureIo();

    const code = await acquireCommand(
      {
        service: 'weather-api',
        calls: 10,
        duration: 600,
        secret: consumer.secret(),
        json: false,
      },
      io,
      {
        now: () => NOW_MS,
        store,
        createClient: () => ({
          createLease: async () => ({ leaseId: 'lease-new', txHash: null }),
        }),
      },
    );

    expect(code).toBe(0);
    const sessions = store.sessions['weather-api'];
    expect(sessions).toHaveLength(2);
    expect(sessions[0].leaseId).toBe('lease-old');
    expect(sessions[1].leaseId).toBe('lease-new');
  });

  it('replaces lease idempotently when same leaseId acquired again', async () => {
    const store = memoryStore({
      'weather-api': [
        {
          service: 'weather-api',
          leaseId: 'lease-1',
          consumer: consumer.publicKey(),
          token: 'kls1.token1',
          callsLimit: 5,
          issuedAt: NOW - 100,
          expiresAt: NOW + 500,
          txHash: 'old-hash',
          network: 'testnet',
        },
      ],
    });
    const { io } = captureIo();

    const code = await acquireCommand(
      {
        service: 'weather-api',
        calls: 15,
        duration: 600,
        secret: consumer.secret(),
        json: false,
      },
      io,
      {
        now: () => NOW_MS,
        store,
        createClient: () => ({
          createLease: async () => ({ leaseId: 'lease-1', txHash: 'new-hash' }),
        }),
      },
    );

    expect(code).toBe(0);
    const sessions = store.sessions['weather-api'];
    expect(sessions).toHaveLength(1);
    expect(sessions[0].leaseId).toBe('lease-1');
    expect(sessions[0].txHash).toBe('new-hash');
    expect(sessions[0].callsLimit).toBe(15);
  });

  it('supports JSON output', async () => {
    const { io, out } = captureIo();
    const code = await acquireCommand(
      {
        service: 'weather-api',
        calls: 1,
        duration: 60,
        secret: consumer.secret(),
        dryRun: false,
        json: true,
      },
      io,
      {
        now: () => NOW_MS,
        store: memoryStore(),
        createClient: () => ({
          quote: async () => 2_000,
          createLease: async () => ({ leaseId: 'lease-json', txHash: 'beef' }),
          getLeaseState: async () => ({
            leaseId: 'lease-json',
            service: 'weather-api',
            provider: 'GPROVIDER',
            consumer: consumer.publicKey(),
            callsLimit: 1,
            callsUsed: 0,
            expiresAt: NOW + 60,
            active: true,
            settled: false,
            pricePaid: 2_000,
          }),
        }),
      },
    );

    expect(code).toBe(0);
    const parsed = JSON.parse(out.join('\n')) as Record<string, unknown>;
    expect(parsed['lease_id']).toBe('lease-json');
    expect(parsed['price_paid']).toBe(2_000);
    expect(parsed['price_per_call']).toBe(2_000);
    expect(String(parsed['session_token'])).toContain('kls1.');
  });

  it('records the actual escrow amount when the service price changes after quoting', async () => {
    const store = memoryStore();
    const { io, err } = captureIo();
    const sequence: string[] = [];

    await acquireCommand(
      { service: 'weather-api', calls: 2, duration: 60, secret: consumer.secret(), json: true },
      io,
      {
        store,
        createClient: () => ({
          quote: async () => {
            sequence.push('quote');
            return 2_000;
          },
          createLease: async () => {
            sequence.push('create');
            return { leaseId: 'lease-changed', txHash: 'beef' };
          },
          getLeaseState: async () => ({
            leaseId: 'lease-changed',
            service: 'weather-api',
            provider: 'GPROVIDER',
            consumer: consumer.publicKey(),
            callsLimit: 2,
            callsUsed: 0,
            expiresAt: NOW + 60,
            active: true,
            settled: false,
            pricePaid: 4_000,
          }),
        }),
      },
    );

    expect(sequence).toEqual(['quote', 'create']);
    expect(store.sessions['weather-api']?.[0]?.pricePaid).toBe(4_000);
    expect(store.sessions['weather-api']?.[0]?.pricePerCall).toBe(2_000);
    expect(err.join('\n')).toContain('quoted 2000, but the lease escrowed 4000');
  });

  it('rejects an invalid secret before touching the chain', async () => {
    const { io, err } = captureIo();
    await expect(
      acquireCommand(
        {
          service: 'weather-api',
          calls: 1,
          duration: 60,
          secret: 'nope',
          dryRun: false,
          json: false,
        },
        io,
        {
          createClient: () => ({
            quote: async () => 0,
            createLease: async () => ({ leaseId: 'x', txHash: 'y' }),
          }),
        },
      ),
    ).rejects.toThrow(/Stellar secret seed/);
    expect(err).toEqual([]);
  });

  it('quotes the price on --dry-run without creating a lease or storing a session', async () => {
    const store = memoryStore();
    const { io, out } = captureIo();
    const quoted: Array<{ service: string; calls: number }> = [];

    const code = await acquireCommand(
      {
        service: 'weather-api',
        calls: 5,
        duration: 300,
        dryRun: true,
        json: false,
      },
      io,
      {
        now: () => NOW_MS,
        store,
        createClient: () => ({
          quote: async (service, calls) => {
            quoted.push({ service, calls });
            return 42;
          },
          createLease: async () => {
            throw new Error('createLease must not run on a dry run');
          },
        }),
      },
    );

    expect(code).toBe(0);
    expect(quoted).toEqual([{ service: 'weather-api', calls: 5 }]);
    expect(store.sessions).toEqual({});
    const text = out.join('\n');
    expect(text).toContain('Dry run');
    expect(text).toContain('calls      : 5');
    expect(text).toContain('duration   : 300s');
    expect(text).toContain('price      : 42');
    expect(text).toContain(new Date((NOW + 300) * 1000).toISOString());
  });

  it('supports JSON dry runs and derives the consumer from --secret', async () => {
    const { io, out } = captureIo();
    const code = await acquireCommand(
      {
        service: 'weather-api',
        calls: 2,
        duration: 60,
        secret: consumer.secret(),
        dryRun: true,
        json: true,
      },
      io,
      {
        now: () => NOW_MS,
        store: memoryStore(),
        createClient: () => ({
          quote: async () => 7,
          createLease: async () => {
            throw new Error('createLease must not run on a dry run');
          },
        }),
      },
    );

    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual({
      dry_run: true,
      service: 'weather-api',
      calls: 2,
      duration: 60,
      price: 7,
      expires_at: NOW + 60,
      consumer: consumer.publicKey(),
    });
  });
});

describe('selectLease', () => {
  const baseSession: LeaseSession = {
    service: 'weather-api',
    leaseId: 'lease-xyz',
    consumer: 'GCC...',
    token: 'kls1.abc.def',
    callsLimit: 12,
    issuedAt: 100,
    expiresAt: 200,
    txHash: null,
    network: 'testnet',
  };

  it('returns undefined when no leases exist', () => {
    expect(selectLease([], NOW, undefined)).toBeUndefined();
  });

  it('selects newest unexpired lease by default', () => {
    const sessions: LeaseSession[] = [
      { ...baseSession, leaseId: 'lease-1', issuedAt: NOW - 100, expiresAt: NOW + 100 },
      { ...baseSession, leaseId: 'lease-2', issuedAt: NOW - 50, expiresAt: NOW + 200 },
      { ...baseSession, leaseId: 'lease-3', issuedAt: NOW - 25, expiresAt: NOW + 300 },
    ];
    const selected = selectLease(sessions, NOW, undefined);
    expect(selected?.leaseId).toBe('lease-3');
  });

  it('ignores expired leases when selecting newest', () => {
    const sessions: LeaseSession[] = [
      { ...baseSession, leaseId: 'lease-1', issuedAt: NOW - 200, expiresAt: NOW - 100 }, // expired
      { ...baseSession, leaseId: 'lease-2', issuedAt: NOW - 50, expiresAt: NOW + 200 }, // valid
    ];
    const selected = selectLease(sessions, NOW, undefined);
    expect(selected?.leaseId).toBe('lease-2');
  });

  it('returns undefined when all leases are expired', () => {
    const sessions: LeaseSession[] = [
      { ...baseSession, leaseId: 'lease-1', expiresAt: NOW - 100 },
      { ...baseSession, leaseId: 'lease-2', expiresAt: NOW - 50 },
    ];
    expect(selectLease(sessions, NOW, undefined)).toBeUndefined();
  });

  it('selects explicit lease by ID', () => {
    const sessions: LeaseSession[] = [
      { ...baseSession, leaseId: 'lease-1', expiresAt: NOW + 100 },
      { ...baseSession, leaseId: 'lease-2', expiresAt: NOW + 100 },
    ];
    const selected = selectLease(sessions, NOW, 'lease-2');
    expect(selected?.leaseId).toBe('lease-2');
  });

  it('selects explicit lease even if expired', () => {
    const sessions: LeaseSession[] = [
      { ...baseSession, leaseId: 'lease-1', expiresAt: NOW + 100 },
      { ...baseSession, leaseId: 'lease-2', expiresAt: NOW - 100 }, // expired
    ];
    const selected = selectLease(sessions, NOW, 'lease-2');
    expect(selected?.leaseId).toBe('lease-2');
  });

  it('returns undefined if explicit lease ID not found', () => {
    const sessions: LeaseSession[] = [
      { ...baseSession, leaseId: 'lease-1', expiresAt: NOW + 100 },
    ];
    expect(selectLease(sessions, NOW, 'lease-nonexistent')).toBeUndefined();
  });
});

describe('envEntriesFor', () => {
  const session: LeaseSession = {
    service: 'weather-api',
    leaseId: 'lease-xyz',
    consumer: 'GCC...',
    token: 'kls1.abc.def',
    callsLimit: 12,
    issuedAt: 100,
    expiresAt: 200,
    txHash: null,
    network: 'testnet',
  };

  it('exposes the temporary keys under KEYLEASE_* names', () => {
    expect(envEntriesFor(session)).toEqual({
      KEYLEASE_SERVICE: 'weather-api',
      KEYLEASE_LEASE_ID: 'lease-xyz',
      KEYLEASE_CONSUMER: 'GCC...',
      KEYLEASE_SESSION_TOKEN: 'kls1.abc.def',
      KEYLEASE_CALLS_LIMIT: '12',
      KEYLEASE_ISSUED_AT: '100',
      KEYLEASE_EXPIRES_AT: '200',
    });
  });
});

describe('quoteEnvValue', () => {
  it('leaves plain values unquoted', () => {
    expect(quoteEnvValue('weather-api')).toBe('weather-api');
    expect(quoteEnvValue('kls1.payload.signature')).toBe('kls1.payload.signature');
    expect(quoteEnvValue('25')).toBe('25');
  });

  it('double-quotes values a shell would split, comment out or expand', () => {
    expect(quoteEnvValue('two words')).toBe('"two words"');
    expect(quoteEnvValue('svc#1')).toBe('"svc#1"');
    expect(quoteEnvValue('a$b')).toBe('"a\\$b"');
    expect(quoteEnvValue('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteEnvValue('back\\slash')).toBe('"back\\\\slash"');
    expect(quoteEnvValue('')).toBe('""');
  });
});

describe('mergeEnv', () => {
  it('appends keys to an empty file', () => {
    expect(mergeEnv('', { A: '1', B: '2' })).toBe('A=1\nB=2\n');
  });

  it('replaces known keys in place and preserves everything else', () => {
    const existing = ['FOO=bar', 'A=old', '# comment', 'A=duplicate', ''].join('\n');
    const merged = mergeEnv(existing, { A: 'new', B: 'added' });
    expect(merged).toBe('FOO=bar\nA=new\n# comment\nB=added\n');
  });

  it('keeps unrelated lines untouched on repeated writes', () => {
    const once = mergeEnv('', { KEYLEASE_SERVICE: 'x' });
    const twice = mergeEnv(once, { KEYLEASE_SERVICE: 'x' });
    expect(twice).toBe(once);
  });

  it('preserves export prefix when rewriting exported keys', () => {
    const existing = 'export KEYLEASE_SESSION_TOKEN=old\n';
    const merged = mergeEnv(existing, { KEYLEASE_SESSION_TOKEN: 'new' });
    expect(merged).toBe('export KEYLEASE_SESSION_TOKEN=new\n');
  });

  it('drops duplicate assignments with mixed export prefixes', () => {
    const existing = ['export KEYLEASE_SESSION_TOKEN=old', 'KEYLEASE_SESSION_TOKEN=also-old', ''].join('\n');
    const merged = mergeEnv(existing, { KEYLEASE_SESSION_TOKEN: 'new' });
    expect(merged).toBe('export KEYLEASE_SESSION_TOKEN=new\n');
  });

  it('handles mixed exported and unexported keys', () => {
    const existing = [
      'export KEYLEASE_SERVICE=weather-api',
      'KEYLEASE_LEASE_ID=lease-old',
      'OTHER_VAR=value',
      'export OTHER_EXPORTED=data',
    ].join('\n');
    const merged = mergeEnv(existing, {
      KEYLEASE_SERVICE: 'updated-service',
      KEYLEASE_SESSION_TOKEN: 'kls1.new',
    });
    expect(merged).toContain('export KEYLEASE_SERVICE=updated-service');
    expect(merged).toContain('KEYLEASE_SESSION_TOKEN=kls1.new');
    expect(merged).toContain('OTHER_VAR=value');
    expect(merged).toContain('export OTHER_EXPORTED=data');
    expect(merged).toContain('KEYLEASE_LEASE_ID=lease-old');
  });

  it('handles trailing comments after values', () => {
    const existing = 'A=old # this is a comment\nB=value\n';
    const merged = mergeEnv(existing, { A: 'new' });
    // Note: mergeEnv captures everything after = as the value, including comments
    expect(merged).toBe('A=new # this is a comment\nB=value\n');
  });

  it('quotes values in place when replacing an existing key', () => {
    expect(mergeEnv('KEYLEASE_SERVICE=old\n', { KEYLEASE_SERVICE: 'new id' })).toBe(
      'KEYLEASE_SERVICE="new id"\n',
    );
  });

  it('round-trips every tricky value through a shell-compatible reader', () => {
    const entries = {
      KEYLEASE_SERVICE: 'weather api #1',
      KEYLEASE_LEASE_ID: 'lease-xyz',
      KEYLEASE_CONSUMER: consumer.publicKey(),
      KEYLEASE_SESSION_TOKEN: 'kls1.a$b.c"d.e\\f',
      KEYLEASE_CALLS_LIMIT: '25',
      KEYLEASE_ISSUED_AT: '1700000000',
      KEYLEASE_EXPIRES_AT: '1700000600',
    };

    const merged = mergeEnv('EXISTING=value\n', entries);
    expect(parseSourcedEnv(merged)).toEqual({ EXISTING: 'value', ...entries });
  });
});

describe('envCommand', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'keylease-env-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes session keys into the target .env', async () => {
    const target = join(dir, '.env');
    const { io, out } = captureIo();
    const store = memoryStore({
      'weather-api': [
        {
          service: 'weather-api',
          leaseId: 'lease-xyz',
          consumer: consumer.publicKey(),
          token: 'kls1.abc.def',
          callsLimit: 3,
          issuedAt: NOW,
          expiresAt: NOW + 600,
          txHash: null,
          network: 'testnet',
        },
      ],
    });

    const code = await envCommand({ service: 'weather-api', file: target, json: false }, io, {
      store,
      now: () => NOW_MS,
    });

    expect(code).toBe(0);
    const written = await readFile(target, 'utf8');
    expect(written).toContain('KEYLEASE_LEASE_ID=lease-xyz');
    expect(written).toContain('KEYLEASE_SESSION_TOKEN=kls1.abc.def');
    expect(out.join('\n')).toContain(target);
  });

  it('selects newest unexpired lease when multiple exist', async () => {
    const target = join(dir, '.env');
    const { io } = captureIo();
    const store = memoryStore({
      'weather-api': [
        {
          service: 'weather-api',
          leaseId: 'lease-old',
          consumer: consumer.publicKey(),
          token: 'kls1.old.token',
          callsLimit: 3,
          issuedAt: NOW - 100,
          expiresAt: NOW + 100,
          txHash: null,
          network: 'testnet',
        },
        {
          service: 'weather-api',
          leaseId: 'lease-new',
          consumer: consumer.publicKey(),
          token: 'kls1.new.token',
          callsLimit: 5,
          issuedAt: NOW - 50,
          expiresAt: NOW + 500,
          txHash: null,
          network: 'testnet',
        },
      ],
    });

    const code = await envCommand({ service: 'weather-api', file: target, json: false }, io, {
      store,
      now: () => NOW_MS,
    });

    expect(code).toBe(0);
    const written = await readFile(target, 'utf8');
    expect(written).toContain('KEYLEASE_LEASE_ID=lease-new');
    expect(written).toContain('KEYLEASE_SESSION_TOKEN=kls1.new.token');
  });

  it('selects explicit lease by ID when provided', async () => {
    const target = join(dir, '.env');
    const { io } = captureIo();
    const store = memoryStore({
      'weather-api': [
        {
          service: 'weather-api',
          leaseId: 'lease-1',
          consumer: consumer.publicKey(),
          token: 'kls1.token1',
          callsLimit: 3,
          issuedAt: NOW - 100,
          expiresAt: NOW + 200,
          txHash: null,
          network: 'testnet',
        },
        {
          service: 'weather-api',
          leaseId: 'lease-2',
          consumer: consumer.publicKey(),
          token: 'kls1.token2',
          callsLimit: 5,
          issuedAt: NOW - 50,
          expiresAt: NOW + 500,
          txHash: null,
          network: 'testnet',
        },
      ],
    });

    const code = await envCommand(
      { service: 'weather-api', file: target, json: false, lease: 'lease-1' },
      io,
      { store, now: () => NOW_MS }
    );

    expect(code).toBe(0);
    const written = await readFile(target, 'utf8');
    expect(written).toContain('KEYLEASE_LEASE_ID=lease-1');
    expect(written).toContain('KEYLEASE_SESSION_TOKEN=kls1.token1');
  });

  it('fails when all leases are expired', async () => {
    const target = join(dir, '.env');
    const { io, err } = captureIo();
    const store = memoryStore({
      'weather-api': [
        {
          service: 'weather-api',
          leaseId: 'lease-1',
          consumer: consumer.publicKey(),
          token: 'kls1.token1',
          callsLimit: 3,
          issuedAt: NOW - 200,
          expiresAt: NOW - 100,
          txHash: null,
          network: 'testnet',
        },
        {
          service: 'weather-api',
          leaseId: 'lease-2',
          consumer: consumer.publicKey(),
          token: 'kls1.token2',
          callsLimit: 5,
          issuedAt: NOW - 150,
          expiresAt: NOW - 50,
          txHash: null,
          network: 'testnet',
        },
      ],
    });

    const code = await envCommand({ service: 'weather-api', file: target, json: false }, io, {
      store,
      now: () => NOW_MS,
    });

    expect(code).toBe(1);
    expect(err.join('\n')).toContain('no valid lease found');
    expect(err.join('\n')).toContain('all 2 leases expired');
  });

  it('quotes a service id that would break a sourced .env', async () => {
    const target = join(dir, '.env');
    const { io } = captureIo();
    const store = memoryStore({
      'weather api #1': [
        {
          service: 'weather api #1',
          leaseId: 'lease-xyz',
          consumer: consumer.publicKey(),
          token: 'kls1.abc.def',
          callsLimit: 3,
          issuedAt: NOW,
          expiresAt: NOW + 600,
          txHash: null,
          network: 'testnet',
        },
      ],
    });

    expect(
      await envCommand({ service: 'weather api #1', file: target, json: false }, io, {
        store,
        now: () => NOW_MS,
      }),
    ).toBe(0);

    const written = await readFile(target, 'utf8');
    expect(written).toContain('KEYLEASE_SERVICE="weather api #1"');
    expect(parseSourcedEnv(written)['KEYLEASE_SERVICE']).toBe('weather api #1');
  });

  it('preserves existing variables in the .env', async () => {
    const target = join(dir, '.env');
    const { io } = captureIo();
    const store = memoryStore({
      'weather-api': [
        {
          service: 'weather-api',
          leaseId: 'lease-xyz',
          consumer: consumer.publicKey(),
          token: 'kls1.abc.def',
          callsLimit: 3,
          issuedAt: NOW,
          expiresAt: NOW + 600,
          txHash: null,
          network: 'testnet',
        },
      ],
    });

    await writeFile(target, 'EXISTING=value\n');

    expect(
      await envCommand({ service: 'weather-api', file: target, json: false }, io, { store, now: () => NOW_MS })
    ).toBe(0);
    const written = await readFile(target, 'utf8');
    expect(written).toContain('EXISTING=value');
    expect(written).toContain('KEYLEASE_SERVICE=weather-api');
  });

  it('tightens an existing 0644 .env to 0600 on write', async () => {
    const target = join(dir, '.env');
    const { io } = captureIo();
    const store = memoryStore({ 'weather-api': session() });
    await writeFile(target, 'EXISTING=value\n', { mode: 0o644 });
    const { chmod } = await import('node:fs/promises');
    await chmod(target, 0o644);

    expect(
      await envCommand({ service: 'weather-api', file: target, json: false }, io, {
        store,
        now: () => NOW_MS,
      }),
    ).toBe(0);

    if (process.platform !== 'win32') {
      const mode = (await stat(target)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it('does not fail the command when chmod is unsupported', async () => {
    const target = join(dir, '.env');
    const { io } = captureIo();
    const store = memoryStore({ 'weather-api': session() });

    const code = await envCommand(
      { service: 'weather-api', file: target, json: false },
      io,
      {
        store,
        now: () => NOW_MS,
        chmod: async () => {
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        },
      },
    );

    expect(code).toBe(0);
    expect(await readFile(target, 'utf8')).toContain('KEYLEASE_LEASE_ID=42');
  });

  it('fails when no lease exists for the service', async () => {
    const { io, err } = captureIo();
    const code = await envCommand(
      { service: 'unknown', file: join(dir, '.env'), json: false },
      io,
      { store: memoryStore(), now: () => NOW_MS }
    );
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('no lease found');
  });

  it('fails when explicit lease ID not found', async () => {
    const { io, err } = captureIo();
    const store = memoryStore({
      'weather-api': [
        {
          service: 'weather-api',
          leaseId: 'lease-1',
          consumer: consumer.publicKey(),
          token: 'kls1.token1',
          callsLimit: 3,
          issuedAt: NOW,
          expiresAt: NOW + 600,
          txHash: null,
          network: 'testnet',
        },
      ],
    });
    const code = await envCommand(
      { service: 'weather-api', file: join(dir, '.env'), json: false, lease: 'lease-nonexistent' },
      io,
      { store, now: () => NOW_MS }
    );
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('no valid lease found');
    expect(err.join('\n')).toContain('requested lease lease-nonexistent not found');
  });

  describe('--unset', () => {
    it('removes KeyLease keys and keeps comments, blanks and other variables', async () => {
      const target = join(dir, 'custom.env');
      await writeFile(
        target,
        [
          '# app config',
          'DATABASE_URL=postgres://localhost/db',
          '',
          'KEYLEASE_SERVICE=weather-api',
          'export KEYLEASE_LEASE_ID=lease-xyz',
          'KEYLEASE_SESSION_TOKEN=kls1.abc.def',
          'KEYLEASE_NETWORK=testnet',
          '# trailing comment',
          '',
        ].join('\n'),
      );
      const { io, out } = captureIo();

      const code = await envCommand(
        { service: '', file: target, json: false, unset: true },
        io,
        // The session store must not be consulted when unsetting.
        { store: { load: async () => { throw new Error('store read'); }, save: async () => {} } as never },
      );

      expect(code).toBe(0);
      expect(await readFile(target, 'utf8')).toBe(
        [
          '# app config',
          'DATABASE_URL=postgres://localhost/db',
          '',
          'KEYLEASE_NETWORK=testnet',
          '# trailing comment',
          '',
        ].join('\n'),
      );
      expect(out.join('\n')).toContain(`Removed 3 keys from ${target}`);
    });

    it('leaves an empty file untouched', async () => {
      const target = join(dir, '.env');
      await writeFile(target, '');
      const { io, out } = captureIo();

      const code = await envCommand({ service: '', file: target, json: false, unset: true }, io);

      expect(code).toBe(0);
      expect(await readFile(target, 'utf8')).toBe('');
      expect(out.join('\n')).toContain('No KeyLease keys found');
    });

    it('succeeds without creating a missing file', async () => {
      const target = join(dir, 'missing.env');
      const { io, out } = captureIo();

      const code = await envCommand({ service: '', file: target, json: true, unset: true }, io);

      expect(code).toBe(0);
      expect(JSON.parse(out.join('\n'))).toEqual({ file: target, removed: [] });
      await expect(readFile(target, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('reports the removed keys as JSON', async () => {
      const target = join(dir, '.env');
      await writeFile(target, 'KEYLEASE_EXPIRES_AT=200\nKEYLEASE_EXPIRES_AT=300\nKEEP=1\n');
      const { io, out } = captureIo();

      const code = await envCommand({ service: '', file: target, json: true, unset: true }, io);

      expect(code).toBe(0);
      expect(JSON.parse(out.join('\n'))).toEqual({ file: target, removed: ['KEYLEASE_EXPIRES_AT'] });
      expect(await readFile(target, 'utf8')).toBe('KEEP=1\n');
    });
  });
});

describe('unsetEnv', () => {
  it('manages exactly the keys that envEntriesFor writes', () => {
    const session: LeaseSession = {
      service: 's',
      leaseId: 'l',
      consumer: 'c',
      token: 't',
      callsLimit: 1,
      issuedAt: 1,
      expiresAt: 2,
      txHash: null,
      network: 'testnet',
    };
    expect([...ENV_MANAGED_KEYS].sort()).toEqual(Object.keys(envEntriesFor(session)).sort());
  });

  it('removes every managed key whatever the export prefix or spacing', () => {
    const input = [
      'KEYLEASE_SERVICE=a',
      'export KEYLEASE_LEASE_ID=b',
      '  export   KEYLEASE_CONSUMER = c',
      'KEYLEASE_SESSION_TOKEN="kls1.x"',
      'KEYLEASE_CALLS_LIMIT=1',
      'KEYLEASE_ISSUED_AT=2',
      'KEYLEASE_EXPIRES_AT=3',
    ].join('\n');
    const { text, removed } = unsetEnv(input);
    expect(text).toBe('');
    expect(removed).toEqual([...ENV_MANAGED_KEYS]);
  });

  it('keeps lookalike keys, commented-out keys and CRLF line endings', () => {
    const input = 'KEYLEASE_SERVICE_URL=x\r\n# KEYLEASE_SERVICE=y\r\nKEYLEASE_SERVICE=z\r\nOTHER=1\r\n';
    expect(unsetEnv(input)).toEqual({
      text: 'KEYLEASE_SERVICE_URL=x\r\n# KEYLEASE_SERVICE=y\r\nOTHER=1\r\n',
      removed: ['KEYLEASE_SERVICE'],
    });
  });

  it('returns empty input unchanged', () => {
    expect(unsetEnv('')).toEqual({ text: '', removed: [] });
  });
});

describe('fileSessionStore', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'keylease-store-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('round-trips sessions through disk in v2 format', async () => {
    const store = fileSessionStore(dir);
    await store.save({
      service: 'weather-api',
      leaseId: 'lease-1',
      consumer: consumer.publicKey(),
      token: 'kls1.x.y',
      callsLimit: 1,
      pricePaid: 12_000,
      pricePerCall: 12_000,
      issuedAt: NOW,
      expiresAt: NOW + 60,
      txHash: null,
      network: 'testnet',
    });

    const reloaded = await fileSessionStore(dir).load();
    expect(reloaded['weather-api']?.[0]?.leaseId).toBe('lease-1');
    expect(reloaded['weather-api']?.[0]?.pricePaid).toBe(12_000);
  });

  it('continues to load legacy sessions without cost fields', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(join(dir, '.keylease'), { recursive: true });
    await writeFile(
      join(dir, '.keylease', 'sessions.json'),
      JSON.stringify({
        'weather-api': {
          service: 'weather-api',
          leaseId: 'lease-old',
          consumer: consumer.publicKey(),
          token: 'kls1.x.y',
          callsLimit: 1,
          issuedAt: NOW,
          expiresAt: NOW + 60,
          txHash: null,
          network: 'testnet',
        },
      }),
    );

    const legacy = await fileSessionStore(dir).load();
    expect(legacy['weather-api']).toHaveLength(1);
    expect(legacy['weather-api']?.[0]?.leaseId).toBe('lease-old');
  });

  it('migrates v1 format (single session) to v2 format (array)', async () => {
    const { writeFile, mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, '.keylease'), { recursive: true });

    const v1Store = {
      'weather-api': {
        service: 'weather-api',
        leaseId: 'lease-v1',
        consumer: consumer.publicKey(),
        token: 'kls1.v1.token',
        callsLimit: 10,
        issuedAt: NOW - 50,
        expiresAt: NOW + 300,
        txHash: 'abc123',
        network: 'testnet',
      },
    };

    await writeFile(join(dir, '.keylease', 'sessions.json'), JSON.stringify(v1Store));

    const store = fileSessionStore(dir);
    const loaded = await store.load();

    expect(loaded['weather-api']).toHaveLength(1);
    expect(loaded['weather-api']?.[0]?.leaseId).toBe('lease-v1');
    expect(loaded['weather-api']?.[0]?.txHash).toBe('abc123');
  });

  it('preserves v2 format (array of sessions) on load', async () => {
    const { writeFile, mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, '.keylease'), { recursive: true });

    const v2Store = {
      'weather-api': [
        {
          service: 'weather-api',
          leaseId: 'lease-1',
          consumer: consumer.publicKey(),
          token: 'kls1.token1',
          callsLimit: 5,
          issuedAt: NOW - 100,
          expiresAt: NOW + 200,
          txHash: null,
          network: 'testnet',
        },
        {
          service: 'weather-api',
          leaseId: 'lease-2',
          consumer: consumer.publicKey(),
          token: 'kls1.token2',
          callsLimit: 10,
          issuedAt: NOW - 50,
          expiresAt: NOW + 300,
          txHash: 'tx123',
          network: 'testnet',
        },
      ],
    };

    await writeFile(join(dir, '.keylease', 'sessions.json'), JSON.stringify(v2Store));

    const store = fileSessionStore(dir);
    const loaded = await store.load();

    expect(loaded['weather-api']).toHaveLength(2);
    expect(loaded['weather-api']?.[0]?.leaseId).toBe('lease-1');
    expect(loaded['weather-api']?.[1]?.leaseId).toBe('lease-2');
  });

  it('handles mixed v1 and v2 services in same store', async () => {
    const { writeFile, mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, '.keylease'), { recursive: true });

    const mixed = {
      'service-v1': {
        service: 'service-v1',
        leaseId: 'lease-v1',
        consumer: consumer.publicKey(),
        token: 'kls1.v1.token',
        callsLimit: 5,
        issuedAt: NOW,
        expiresAt: NOW + 100,
        txHash: null,
        network: 'testnet',
      },
      'service-v2': [
        {
          service: 'service-v2',
          leaseId: 'lease-2a',
          consumer: consumer.publicKey(),
          token: 'kls1.2a.token',
          callsLimit: 3,
          issuedAt: NOW - 50,
          expiresAt: NOW + 150,
          txHash: null,
          network: 'testnet',
        },
        {
          service: 'service-v2',
          leaseId: 'lease-2b',
          consumer: consumer.publicKey(),
          token: 'kls1.2b.token',
          callsLimit: 7,
          issuedAt: NOW - 25,
          expiresAt: NOW + 200,
          txHash: null,
          network: 'testnet',
        },
      ],
    };

    await writeFile(join(dir, '.keylease', 'sessions.json'), JSON.stringify(mixed));

    const store = fileSessionStore(dir);
    const loaded = await store.load();

    expect(loaded['service-v1']).toHaveLength(1);
    expect(loaded['service-v1']?.[0]?.leaseId).toBe('lease-v1');
    expect(loaded['service-v2']).toHaveLength(2);
    expect(loaded['service-v2']?.[0]?.leaseId).toBe('lease-2a');
    expect(loaded['service-v2']?.[1]?.leaseId).toBe('lease-2b');
  });

  it('replaces lease idempotently when same leaseId saved again', async () => {
    const store = fileSessionStore(dir);
    const session1 = {
      service: 'weather-api',
      leaseId: 'lease-1',
      consumer: consumer.publicKey(),
      token: 'kls1.token1',
      callsLimit: 5,
      issuedAt: NOW - 50,
      expiresAt: NOW + 300,
      txHash: 'old-hash',
      network: 'testnet' as const,
    };

    await store.save(session1);
    let loaded = await store.load();
    expect(loaded['weather-api']).toHaveLength(1);
    expect(loaded['weather-api']?.[0]?.txHash).toBe('old-hash');

    const session2 = {
      ...session1,
      txHash: 'new-hash',
      callsLimit: 10,
    };

    await store.save(session2);
    loaded = await store.load();
    expect(loaded['weather-api']).toHaveLength(1);
    expect(loaded['weather-api']?.[0]?.txHash).toBe('new-hash');
    expect(loaded['weather-api']?.[0]?.callsLimit).toBe(10);
  });

  it('rejects a corrupt store with an actionable error', async () => {
    await mkdir(join(dir, '.keylease'), { recursive: true });
    await writeFile(join(dir, '.keylease', 'sessions.json'), 'not json');
    const store = fileSessionStore(dir);
    await expect(store.load()).rejects.toThrow(/Cannot read session store.*corrupt.*Back up or repair/);
  });

  const sessionFor = (service: string, leaseId: string) => ({
    service,
    leaseId,
    consumer: consumer.publicKey(),
    token: 'kls1.x.y',
    callsLimit: 1,
    issuedAt: NOW,
    expiresAt: NOW + 60,
    txHash: null,
    network: 'testnet',
  });

  it('keeps both sessions when two saves race', async () => {
    // Separate store instances model two `acquire` commands in one process.
    await Promise.all([
      fileSessionStore(dir).save(sessionFor('weather-api', 'lease-1')),
      fileSessionStore(dir).save(sessionFor('maps-api', 'lease-2')),
      fileSessionStore(dir).save(sessionFor('search-api', 'lease-3')),
    ]);

    const reloaded = await fileSessionStore(dir).load();
    expect(Object.keys(reloaded).sort()).toEqual(['maps-api', 'search-api', 'weather-api']);
    // No lock or temp files are left behind.
    expect(await readdir(join(dir, '.keylease'))).toEqual(['sessions.json']);
  });

  it('waits for a lock held by another process', async () => {
    const lockPath = join(dir, '.keylease', 'sessions.json.lock');
    await mkdir(join(dir, '.keylease'), { recursive: true });
    await writeFile(lockPath, '12345\n');

    const saving = fileSessionStore(dir, { lockTimeoutMs: 2_000 }).save(
      sessionFor('weather-api', 'lease-1'),
    );
    setTimeout(() => void rm(lockPath, { force: true }), 100);
    await saving;

    const reloaded = await fileSessionStore(dir).load();
    expect(reloaded['weather-api']?.[0]?.leaseId).toBe('lease-1');
  });

  it('surfaces a clear error when the lock stays held', async () => {
    await mkdir(join(dir, '.keylease'), { recursive: true });
    await writeFile(join(dir, '.keylease', 'sessions.json.lock'), '12345\n');

    const store = fileSessionStore(dir, { lockTimeoutMs: 50 });
    const failure = store.save(sessionFor('weather-api', 'lease-1'));
    await expect(failure).rejects.toBeInstanceOf(SessionStoreError);
    await expect(failure).rejects.toMatchObject({ code: 'locked' });
    await expect(failure).rejects.toThrow(/locked.*sessions\.json\.lock/);
  });

  it('removes a stale lock once and retries', async () => {
    const lockPath = join(dir, '.keylease', 'sessions.json.lock');
    await mkdir(join(dir, '.keylease'), { recursive: true });
    await writeFile(lockPath, '12345\n');
    const old = new Date(Date.now() - 60_000);
    await utimes(lockPath, old, old);

    await fileSessionStore(dir, { lockTimeoutMs: 50, staleLockMs: 10_000 }).save(
      sessionFor('weather-api', 'lease-1'),
    );
    const reloaded = await fileSessionStore(dir).load();
    expect(reloaded['weather-api']?.[0]?.leaseId).toBe('lease-1');
  });

  it('serializes saveAll with concurrent saves', async () => {
    const store = fileSessionStore(dir);
    await store.save(sessionFor('weather-api', 'lease-1'));
    await Promise.all([
      store.saveAll({ 'weather-api': [sessionFor('weather-api', 'lease-1')] }),
      store.save(sessionFor('maps-api', 'lease-2')),
    ]);
    const reloaded = await fileSessionStore(dir).load();
    expect(Object.keys(reloaded).sort()).toEqual(['maps-api', 'weather-api']);
  });

  it('reports a missing store with guidance to acquire a lease', async () => {
    await expect(fileSessionStore(dir).load()).rejects.toThrow(
      /Cannot read session store.*missing.*keylease acquire/,
    );
  });
});

describe('formatTokenAmount', () => {
  it('renders smallest units as trimmed XLM', () => {
    expect(formatTokenAmount(10_000_000)).toBe('1 XLM');
    expect(formatTokenAmount(1_500_000)).toBe('0.15 XLM');
    expect(formatTokenAmount(1)).toBe('0.0000001 XLM');
    expect(formatTokenAmount(0)).toBe('0 XLM');
  });
});

describe('quoteCommand', () => {
  it('prices a call batch in smallest units and XLM', async () => {
    const { io, out } = captureIo();
    const seen: Array<{ service: string; calls: number }> = [];

    const code = await quoteCommand({ service: 'weather-api', calls: 3, json: false }, io, {
      createClient: () => ({
        quote: async (service, calls) => {
          seen.push({ service, calls });
          return 4_500_000;
        },
      }),
    });

    expect(code).toBe(0);
    expect(seen).toEqual([{ service: 'weather-api', calls: 3 }]);
    expect(out.join('\n')).toContain('4500000');
    expect(out.join('\n')).toContain('0.45 XLM');
  });

  it('supports --json output including the asset', async () => {
    const { io, out } = captureIo();
    const code = await quoteCommand({ service: 'weather-api', calls: 2, json: true }, io, {
      createClient: () => ({ quote: async () => 2_000_000 }),
    });

    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual({
      service: 'weather-api',
      calls: 2,
      price: 2_000_000,
      asset: 'XLM',
    });
  });

  it('surfaces an unknown service as Error(Contract, #3)', async () => {
    const { io } = captureIo();
    await expect(
      quoteCommand({ service: 'ghost-api', calls: 1, json: false }, io, {
        createClient: () => ({
          quote: async () => {
            throw new ContractCallError('quote', 3, 'host invocation failed');
          },
        }),
      }),
    ).rejects.toMatchObject({ name: 'ContractCallError', method: 'quote', code: 3 });
  });

  it('pages through list_services, marks inactive services, continues on errors and supports JSON', async () => {
    const pages: Array<{ start: number; limit: number }> = [];
    const { io, out, err } = captureIo();

    const code = await quoteCommand(
      { all: true, calls: 2, json: false },
      io,
      {
        pageSize: 2,
        createClient: () => ({
          listServices: async (start, limit) => {
            pages.push({ start, limit });
            if (start === 0) return ['alpha', 'beta'];
            if (start === 2) return ['gamma', 'delta'];
            return [];
          },
          getService: async (service) => ({
            service,
            provider: 'GP',
            pricePerCall: 1_000_000,
            active: service !== 'beta',
          }),
          quote: async (service) => {
            if (service === 'gamma') {
              throw new Error('service temporarily unavailable');
            }
            return service === 'alpha' ? 2_000_000 : 4_000_000;
          },
        }),
      },
    );

    expect(code).toBe(1);
    expect(pages).toEqual([
      { start: 0, limit: 2 },
      { start: 2, limit: 2 },
      { start: 4, limit: 2 },
    ]);
    const text = out.join('\n');
    expect(text).toContain('alpha: 2000000 (0.2 XLM)');
    expect(text).toContain('beta: inactive (skipped)');
    expect(text).toContain('delta: 4000000 (0.4 XLM)');
    expect(err.join('\n')).toContain('gamma: service temporarily unavailable');

    const jsonIo = captureIo();
    expect(
      await quoteCommand({ all: true, calls: 1, json: true }, jsonIo.io, {
        pageSize: 2,
        createClient: () => ({
          listServices: async (start) => (start === 0 ? ['alpha', 'beta'] : []),
          getService: async (service) => ({
            service,
            provider: 'GP',
            pricePerCall: 1_000_000,
            active: service !== 'beta',
          }),
          quote: async () => 1_000_000,
        }),
      }),
    ).toBe(0);
    expect(JSON.parse(jsonIo.out.join('\n'))).toEqual({
      calls: 1,
      asset: 'XLM',
      services: [
        { service: 'alpha', calls: 1, active: true, status: 'active', price: 1_000_000, amount: '0.1 XLM' },
        { service: 'beta', calls: 1, active: false, status: 'inactive' },
      ],
      errors: [],
    });
  });

  it('handles an empty service registry cleanly for quote --all', async () => {
    const human = captureIo();
    expect(
      await quoteCommand({ all: true, calls: 1, json: false }, human.io, {
        createClient: () => ({
          listServices: async () => [],
          quote: async () => 0,
        }),
      }),
    ).toBe(0);
    expect(human.out.join('\n')).toContain('No registered services found.');

    const json = captureIo();
    expect(
      await quoteCommand({ all: true, calls: 3, json: true }, json.io, {
        createClient: () => ({
          listServices: async () => [],
          quote: async () => 0,
        }),
      }),
    ).toBe(0);
    expect(JSON.parse(json.out.join('\n'))).toEqual({
      calls: 3,
      asset: 'XLM',
      services: [],
      errors: [],
    });
  });
});

describe('acquireCommand --wait-for-index', () => {
  it('returns immediately without sleeping when the new lease is already visible', async () => {
    const store = memoryStore();
    const { io, out, err } = captureIo();
    const sleepCalls: number[] = [];

    const code = await acquireCommand(
      {
        service: 'weather-api',
        calls: 2,
        duration: 60,
        secret: consumer.secret(),
        dryRun: false,
        waitForIndex: true,
        indexTimeoutMs: 5_000,
        json: true,
      },
      io,
      {
        store,
        now: () => NOW_MS,
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
        createClient: () => ({
          quote: async () => 2_000,
          createLease: async () => ({ leaseId: '101', txHash: 'hash-101' }),
          getLeaseState: async () => ({
            leaseId: '101',
            service: 'weather-api',
            provider: 'GP',
            consumer: consumer.publicKey(),
            callsLimit: 2,
            callsUsed: 0,
            expiresAt: NOW + 60,
            active: true,
            settled: false,
            pricePaid: 2_000,
          }),
          getConsumerLeases: async () => ['99', '101'],
        }),
      },
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(sleepCalls).toEqual([]);
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      lease_id: '101',
      indexed: true,
    });
  });

  it('polls with backoff until delayed visibility succeeds', async () => {
    const store = memoryStore();
    const { io, out, err } = captureIo();
    let poll = 0;
    let fakeNow = NOW_MS;
    const sleepCalls: number[] = [];

    const code = await acquireCommand(
      {
        service: 'weather-api',
        calls: 2,
        duration: 60,
        secret: consumer.secret(),
        dryRun: false,
        waitForIndex: true,
        indexTimeoutMs: 5_000,
        json: false,
      },
      io,
      {
        store,
        now: () => fakeNow,
        sleep: async (ms) => {
          sleepCalls.push(ms);
          fakeNow += ms;
        },
        createClient: () => ({
          quote: async () => 2_000,
          createLease: async () => ({ leaseId: '202', txHash: 'hash-202' }),
          getConsumerLeases: async () => {
            poll += 1;
            return poll >= 3 ? ['202'] : [];
          },
        }),
      },
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(poll).toBe(3);
    expect(sleepCalls).toEqual([250, 500]);
    expect(out.join('\n')).toContain('indexed    : yes');
  });

  it('returns the lease id with non-zero exit code and clear message on timeout', async () => {
    const store = memoryStore();
    const { io, out, err } = captureIo();
    let fakeNow = NOW_MS;
    const sleepCalls: number[] = [];

    const code = await acquireCommand(
      {
        service: 'weather-api',
        calls: 2,
        duration: 60,
        secret: consumer.secret(),
        dryRun: false,
        waitForIndex: true,
        indexTimeoutMs: 600,
        json: true,
      },
      io,
      {
        store,
        now: () => fakeNow,
        sleep: async (ms) => {
          sleepCalls.push(ms);
          fakeNow += ms;
        },
        createClient: () => ({
          quote: async () => 2_000,
          createLease: async () => ({ leaseId: '303', txHash: 'hash-303' }),
          getConsumerLeases: async () => [],
        }),
      },
    );

    expect(code).toBe(1);
    expect(sleepCalls).toEqual([250, 350]);
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      lease_id: '303',
      indexed: false,
    });
    expect(err.join('\n')).toContain('timed out waiting for lease 303');
  });
});

describe('env file targeting and idempotent writes', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'keylease-env-file-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function storeFor(leaseSession: LeaseSession) {
    return memoryStore({ [leaseSession.service]: [leaseSession] });
  }

  it('creates missing parent directories for a custom --file path', async () => {
    const target = join(dir, 'apps', 'web', '.env.local');
    const { io } = captureIo();
    const leaseSession = session();
    const code = await envCommand(
      { service: leaseSession.service, file: target, json: false },
      io,
      { store: storeFor(leaseSession), now: () => NOW_MS },
    );

    expect(code).toBe(0);
    const written = await readFile(target, 'utf8');
    expect(written).toContain('KEYLEASE_LEASE_ID=42');
  });

  it('rejects a directory as the target env path', async () => {
    const target = join(dir, 'not-a-file');
    await mkdir(target);
    const leaseSession = session();
    const { io } = captureIo();

    await expect(
      envCommand(
        { service: leaseSession.service, file: target, json: false },
        io,
        { store: storeFor(leaseSession), now: () => NOW_MS },
      ),
    ).rejects.toThrow(/is a directory/);
  });

  it('skips writing and prints unchanged when content already matches', async () => {
    const target = join(dir, '.env');
    const leaseSession = session();
    const entries = envEntriesFor(leaseSession);
    const existing = mergeEnv('EXISTING=value\n', entries);
    await writeFile(target, existing, { mode: 0o600 });
    const before = (await stat(target)).mtimeMs;
    const write = vi.fn(async (path: string, contents: string) => {
      await writeFile(path, contents);
    });
    const chmod = vi.fn(async () => undefined);
    const { io, out } = captureIo();

    const code = await envCommand(
      { service: leaseSession.service, file: target, json: false },
      io,
      {
        store: storeFor(leaseSession),
        now: () => NOW_MS,
        writeFile: write,
        chmod,
      },
    );

    expect(code).toBe(0);
    expect(write).not.toHaveBeenCalled();
    expect(chmod).toHaveBeenCalled();
    expect((await stat(target)).mtimeMs).toBe(before);
    expect(out.join('\n')).toContain('unchanged');
  });

  it('keeps the permission check active and suppresses the note when quiet', async () => {
    const target = join(dir, '.env');
    const leaseSession = session();
    await writeFile(target, mergeEnv('', envEntriesFor(leaseSession)), { mode: 0o600 });
    const chmod = vi.fn(async () => undefined);
    const { io, out } = captureIo();

    const code = await envCommand(
      { service: leaseSession.service, file: target, json: false, quiet: true },
      io,
      {
        store: storeFor(leaseSession),
        now: () => NOW_MS,
        chmod,
      },
    );

    expect(code).toBe(0);
    expect(chmod).toHaveBeenCalled();
    expect(out).toEqual([]);
  });
});
