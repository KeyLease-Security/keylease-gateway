import { describe, expect, it, vi } from 'vitest';
import { SessionStoreError, type LeaseSession, type SessionStore } from './lease.js';
import { doctorCommand, type DoctorCheck } from './doctor.js';
import { run, type CliIo } from '../index.js';

const NOW_MS = 1_700_000_000_000;
const NOW = NOW_MS / 1000;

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

function session(overrides: Partial<LeaseSession> = {}): LeaseSession {
  return {
    service: 'weather-api',
    leaseId: '42',
    consumer: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    token: 'kls1.payload.sig',
    callsLimit: 10,
    issuedAt: NOW - 60,
    expiresAt: NOW + 600,
    txHash: null,
    network: 'testnet',
    ...overrides,
  };
}

function memoryStore(sessions: Record<string, LeaseSession[]> = {}): SessionStore {
  return {
    load: vi.fn(async () => sessions),
    save: vi.fn(async () => undefined),
    saveAll: vi.fn(async () => undefined),
  };
}

const missingStore: SessionStore = {
  load: vi.fn(async () => {
    throw new SessionStoreError('missing', '/tmp/.keylease/sessions.json');
  }),
  save: vi.fn(async () => undefined),
  saveAll: vi.fn(async () => undefined),
};

describe('doctorCommand', () => {
  it('runs offline checks only when no network is explicitly configured', async () => {
    const { io, out } = captureIo();
    const checkRpc = vi.fn(async () => undefined);
    const checkContract = vi.fn(async () => undefined);

    const code = await doctorCommand({ json: false }, io, {
      env: {},
      config: {},
      store: memoryStore(),
      now: () => NOW_MS,
      checkRpc,
      checkContract,
    });

    expect(code).toBe(0);
    expect(checkRpc).not.toHaveBeenCalled();
    expect(checkContract).not.toHaveBeenCalled();
    const text = out.join('\n');
    expect(text).toContain('KeyLease doctor');
    expect(text).toContain('PASS  config');
    expect(text).toContain('PASS  sessions');
    expect(text).toContain('no stored sessions');
    expect(text).toContain('All checks passed.');
  });

  it('reports stored and active leases from the session store', async () => {
    const { io, out } = captureIo();
    const store = memoryStore({
      'weather-api': [
        session(),
        session({ expiresAt: NOW - 1 }),
      ],
    });

    expect(
      await doctorCommand({ json: true }, io, {
        env: {},
        config: {},
        store,
        now: () => NOW_MS,
      }),
    ).toBe(0);

    const result = JSON.parse(out.join('\n')) as { checks: DoctorCheck[] };
    expect(result.checks).toEqual(
      expect.arrayContaining([
        {
          name: 'sessions',
          ok: true,
          detail: '2 stored leases, 1 active',
        },
      ]),
    );
  });

  it('treats a missing session store as a passing offline check', async () => {
    const { io, out } = captureIo();

    expect(
      await doctorCommand({ json: true }, io, {
        env: {},
        config: {},
        store: missingStore,
      }),
    ).toBe(0);

    const result = JSON.parse(out.join('\n')) as { checks: DoctorCheck[] };
    expect(result.checks).toContainEqual({
      name: 'sessions',
      ok: true,
      detail: 'no stored sessions',
    });
  });

  it('fails when the session store is corrupt but still passes config', async () => {
    const { io, out } = captureIo();
    const store: SessionStore = {
      load: vi.fn(async () => {
        throw new SessionStoreError('corrupt', '/tmp/.keylease/sessions.json');
      }),
      save: vi.fn(async () => undefined),
      saveAll: vi.fn(async () => undefined),
    };

    expect(
      await doctorCommand({ json: false }, io, {
        env: {},
        config: {},
        store,
      }),
    ).toBe(1);

    const text = out.join('\n');
    expect(text).toContain('PASS  config');
    expect(text).toContain('FAIL  sessions');
    expect(text).toContain('One or more checks failed.');
  });

  it('checks config resolution precedence and reports invalid config without skipping sessions', async () => {
    const { io, out } = captureIo();
    const store = memoryStore();
    const code = await doctorCommand({ json: true }, io, {
      env: { KEYLEASE_NETWORK: 'mainnet' },
      config: { network: 'testnet', rpc: 'https://file.example.com' },
      store,
      now: () => NOW_MS,
      checkRpc: async () => undefined,
    });

    // No network probes are injected, but network is explicitly configured via
    // env, so use injectable probes to avoid real network access.
    expect(code).toBe(1);
    const result = JSON.parse(out.join('\n')) as { checks: DoctorCheck[] };
    expect(result.checks[0]).toMatchObject({ name: 'config', ok: true });
    expect(result.checks[0]?.detail).toContain('network=mainnet');

    const failedIo = captureIo();
    const configError = await doctorCommand({ json: true }, failedIo.io, {
      env: { KEYLEASE_NETWORK: 'bogus' },
      config: {},
      store,
    });
    expect(configError).toBe(1);
    const failed = JSON.parse(failedIo.out.join('\n')) as { checks: DoctorCheck[] };
    expect(failed.checks[0]).toMatchObject({ name: 'config', ok: false });
    expect(failed.checks[0]?.detail).toContain('unknown network');
    expect(failed.checks).toContainEqual(
      expect.objectContaining({ name: 'sessions', ok: true }),
    );
  });

  it('runs RPC and contract checks when network flags are provided', async () => {
    const { io, out } = captureIo();
    const checkRpc = vi.fn(async () => undefined);
    const checkContract = vi.fn(async () => undefined);
    const contract = 'CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC';

    const code = await doctorCommand(
      { network: 'testnet', rpc: 'https://rpc.example.com/key', contract, json: true },
      io,
      {
        env: {},
        config: {},
        store: memoryStore(),
        checkRpc,
        checkContract,
      },
    );

    expect(code).toBe(0);
    expect(checkRpc).toHaveBeenCalledWith('https://rpc.example.com/key');
    expect(checkContract).toHaveBeenCalledWith('https://rpc.example.com/key', contract);
    const result = JSON.parse(out.join('\n')) as { checks: DoctorCheck[] };
    expect(result.checks).toEqual(
      expect.arrayContaining([
        { name: 'rpc', ok: true, detail: 'reachable at https://rpc.example.com' },
        { name: 'contract', ok: true, detail: `${contract} found on testnet` },
      ]),
    );
    expect(out.join('\n')).not.toContain('/key');
  });

  it('fails when RPC is unreachable or the contract is absent', async () => {
    const { io, out } = captureIo();
    const contract = 'CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC';
    const code = await doctorCommand(
      { rpc: 'https://rpc.example.com', contract, json: true },
      io,
      {
        env: {},
        config: {},
        store: memoryStore(),
        checkRpc: vi.fn(async () => {
          throw new Error('connect ECONNREFUSED');
        }),
        checkContract: vi.fn(async () => {
          throw new Error('contract not found');
        }),
      },
    );

    expect(code).toBe(1);
    const result = JSON.parse(out.join('\n')) as { checks: DoctorCheck[] };
    expect(result.checks).toContainEqual({
      name: 'rpc',
      ok: false,
      detail: 'connect ECONNREFUSED',
    });
    expect(result.checks).toContainEqual({
      name: 'contract',
      ok: false,
      detail: 'contract not found',
    });
  });

  it('fails the contract check when network is configured but contract is unset', async () => {
    const { io, out } = captureIo();
    const code = await doctorCommand(
      { network: 'testnet', json: true },
      io,
      {
        env: {},
        config: {},
        store: memoryStore(),
        checkRpc: vi.fn(async () => undefined),
      },
    );

    expect(code).toBe(1);
    const result = JSON.parse(out.join('\n')) as { checks: DoctorCheck[] };
    expect(result.checks).toContainEqual({
      name: 'contract',
      ok: false,
      detail: 'contract id is not configured (set KEYLEASE_CONTRACT_ID or --contract)',
    });
  });

  it('dispatches through run() with injected dependencies and JSON output', async () => {
    const { io, out } = captureIo();
    const code = await run(['doctor', '--json'], io, {
      cwd: '/',
      environment: {},
      config: {},
      doctor: {
        store: memoryStore(),
        now: () => NOW_MS,
      },
    });

    expect(code).toBe(0);
    const result = JSON.parse(out.join('\n')) as { checks: DoctorCheck[] };
    expect(result.checks.map((check) => check.name)).toEqual(['config', 'sessions']);
  });

  it('parses doctor flags and rejects stray positionals', async () => {
    const { io } = captureIo();
    expect(
      await run(['doctor', '--network', 'local', '--json'], io, {
        cwd: '/',
        environment: {},
        config: {},
        doctor: {
          store: memoryStore(),
          checkRpc: async () => undefined,
        },
      }),
    ).toBe(1);
    expect(
      await run(['doctor', 'extra'], io, { cwd: '/', environment: {}, config: {} }),
    ).toBe(2);
  });
});
