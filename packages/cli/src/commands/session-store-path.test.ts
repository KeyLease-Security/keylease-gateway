import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  fileSessionStore,
  KEYLEASE_HOME_ENV,
  resolveSessionStoreBase,
  resolveSessionStorePath,
  SessionStoreError,
  type LeaseSession,
} from './lease.js';
import { sessionsCommand } from './sessions.js';
import { doctorCommand } from './doctor.js';
import type { CliIo } from '../index.js';

const NOW_MS = 1_700_000_000_000;
const NOW = NOW_MS / 1000;
const CONSUMER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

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
    consumer: CONSUMER,
    token: 'kls1.payload.signature',
    callsLimit: 10,
    issuedAt: NOW,
    expiresAt: NOW + 600,
    txHash: null,
    network: 'testnet',
    ...overrides,
  };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function withKeyleaseHome<T>(
  value: string | undefined,
  task: () => Promise<T> | T,
): Promise<T> {
  const previous = process.env[KEYLEASE_HOME_ENV];
  if (value === undefined) delete process.env[KEYLEASE_HOME_ENV];
  else process.env[KEYLEASE_HOME_ENV] = value;
  try {
    return await task();
  } finally {
    if (previous === undefined) delete process.env[KEYLEASE_HOME_ENV];
    else process.env[KEYLEASE_HOME_ENV] = previous;
  }
}

describe('resolveSessionStorePath', () => {
  let root: string;
  let cwd: string;
  let home: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'keylease-home-test-'));
    cwd = join(root, 'work dir');
    home = join(root, 'fake home');
    await mkdir(cwd, { recursive: true });
    await mkdir(home, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('uses the working directory store when KEYLEASE_HOME is unset', () => {
    expect(resolveSessionStoreBase({ cwd, env: {} })).toBe(resolve(cwd));
    expect(resolveSessionStorePath({ cwd, env: {} })).toBe(
      join(resolve(cwd), '.keylease', 'sessions.json'),
    );
  });

  it('treats an empty KEYLEASE_HOME as unset', () => {
    expect(resolveSessionStorePath({ cwd, env: { KEYLEASE_HOME: '' } })).toBe(
      join(resolve(cwd), '.keylease', 'sessions.json'),
    );
  });

  it('uses an absolute KEYLEASE_HOME as the base', () => {
    const custom = join(root, 'custom state');
    expect(resolveSessionStorePath({ cwd, env: { KEYLEASE_HOME: custom } })).toBe(
      join(custom, '.keylease', 'sessions.json'),
    );
  });

  it('resolves a relative KEYLEASE_HOME against the working directory', () => {
    expect(resolveSessionStorePath({ cwd, env: { KEYLEASE_HOME: 'state/dir' } })).toBe(
      join(resolve(cwd), 'state', 'dir', '.keylease', 'sessions.json'),
    );
  });

  it('expands a leading ~ on POSIX to the home directory', () => {
    const options = { cwd, platform: 'linux' as const, homeDir: home };
    expect(resolveSessionStorePath({ ...options, env: { KEYLEASE_HOME: '~' } })).toBe(
      join(home, '.keylease', 'sessions.json'),
    );
    expect(
      resolveSessionStorePath({ ...options, env: { KEYLEASE_HOME: '~/keylease-state' } }),
    ).toBe(join(home, 'keylease-state', '.keylease', 'sessions.json'));
  });

  it('expands ~/ with nested relative segments on POSIX', () => {
    expect(
      resolveSessionStorePath({
        cwd,
        env: { KEYLEASE_HOME: '~/nested/store dir' },
        platform: 'darwin',
        homeDir: home,
      }),
    ).toBe(join(home, 'nested', 'store dir', '.keylease', 'sessions.json'));
  });

  it('does not expand ~user forms on POSIX', () => {
    expect(
      resolveSessionStorePath({
        cwd,
        env: { KEYLEASE_HOME: '~other/state' },
        platform: 'linux',
        homeDir: home,
      }),
    ).toBe(join(resolve(cwd), '~other', 'state', '.keylease', 'sessions.json'));
  });

  it('does not expand ~ on Windows', () => {
    const options = { cwd, platform: 'win32' as const, homeDir: home };
    for (const value of ['~', '~/state', '~\\state']) {
      expect(resolveSessionStorePath({ ...options, env: { KEYLEASE_HOME: value } })).toBe(
        join(resolve(cwd, value), '.keylease', 'sessions.json'),
      );
    }
  });

  it('reads KEYLEASE_HOME from process.env when no env object is given', async () => {
    const custom = join(root, 'from process env');
    await withKeyleaseHome(custom, () => {
      expect(resolveSessionStorePath({ cwd })).toBe(
        join(custom, '.keylease', 'sessions.json'),
      );
    });
  });
});

describe('fileSessionStore with KEYLEASE_HOME', () => {
  let root: string;
  let cwd: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'keylease-home-store-'));
    cwd = join(root, 'checkout');
    await mkdir(cwd, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('keeps the default working-directory store when KEYLEASE_HOME is unset', async () => {
    const store = fileSessionStore(cwd, { env: {} });
    await store.save(session());

    expect(await readdir(join(cwd, '.keylease'))).toEqual(['sessions.json']);
    expect(await readFile(join(cwd, '.keylease', 'sessions.json'), 'utf8')).toContain(
      '"leaseId": "42"',
    );
    await expect(fileSessionStore(cwd, { env: {} }).load()).resolves.toMatchObject({
      'weather-api': [{ leaseId: '42' }],
    });
  });

  it('uses an absolute KEYLEASE_HOME for reads and writes', async () => {
    const custom = join(root, 'mounted cache');
    const env = { KEYLEASE_HOME: custom };
    const store = fileSessionStore(cwd, { env });
    await store.save(session());

    expect(await pathExists(join(cwd, '.keylease'))).toBe(false);
    expect(await readdir(join(custom, '.keylease'))).toEqual(['sessions.json']);
    await expect(fileSessionStore(cwd, { env }).load()).resolves.toMatchObject({
      'weather-api': [{ leaseId: '42' }],
    });
  });

  it('resolves a relative KEYLEASE_HOME against the working directory', async () => {
    const env = { KEYLEASE_HOME: 'state dir' };
    await fileSessionStore(cwd, { env }).save(session({ leaseId: 'relative-1' }));

    const expected = join(cwd, 'state dir', '.keylease', 'sessions.json');
    expect(await readFile(expected, 'utf8')).toContain('"leaseId": "relative-1"');
    expect(await pathExists(join(cwd, '.keylease'))).toBe(false);
    await expect(fileSessionStore(cwd, { env }).load()).resolves.toMatchObject({
      'weather-api': [{ leaseId: 'relative-1' }],
    });
  });

  it('creates the .keylease directory recursively on the first write only', async () => {
    const base = join(root, 'deep', 'nested', 'base');
    const env = { KEYLEASE_HOME: base };
    const store = fileSessionStore(cwd, { env });

    await store.save(session({ leaseId: 'first' }));
    const storeDir = join(base, '.keylease');
    expect(await pathExists(storeDir)).toBe(true);
    if (process.platform !== 'win32') {
      expect((await stat(storeDir)).mode & 0o777).toBe(0o700);
      expect((await stat(join(storeDir, 'sessions.json'))).mode & 0o777).toBe(0o600);
    }

    await store.save(session({ leaseId: 'second' }));
    expect(await readdir(storeDir)).toEqual(['sessions.json']);
    expect((await fileSessionStore(cwd, { env }).load())['weather-api']).toHaveLength(2);
  });

  it('does not create the directory on a read-only load', async () => {
    const base = join(root, 'absent');
    const store = fileSessionStore(cwd, { env: { KEYLEASE_HOME: base } });

    await expect(store.load()).rejects.toMatchObject({ code: 'missing' });
    const error = await store.load().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SessionStoreError);
    expect((error as Error).message).toContain(join(base, '.keylease', 'sessions.json'));
    expect(await pathExists(base)).toBe(false);
    expect(await pathExists(join(cwd, '.keylease'))).toBe(false);
  });

  it('isolates stores for different KEYLEASE_HOME values without touching others', async () => {
    const first = join(root, 'first');
    const second = join(root, 'second');
    await fileSessionStore(cwd, { env: {} }).save(session({ leaseId: 'default' }));
    await fileSessionStore(cwd, { env: { KEYLEASE_HOME: first } }).save(
      session({ leaseId: 'first' }),
    );

    await fileSessionStore(cwd, { env: { KEYLEASE_HOME: second } }).save(
      session({ leaseId: 'second' }),
    );

    await expect(
      fileSessionStore(cwd, { env: { KEYLEASE_HOME: first } }).load(),
    ).resolves.toMatchObject({ 'weather-api': [{ leaseId: 'first' }] });
    await expect(fileSessionStore(cwd, { env: {} }).load()).resolves.toMatchObject({
      'weather-api': [{ leaseId: 'default' }],
    });
    expect(await pathExists(join(cwd, 'second'))).toBe(false);
    expect(await readFile(join(cwd, '.keylease', 'sessions.json'), 'utf8')).toContain(
      '"leaseId": "default"',
    );
  });

  it('reports a clear error when the store file is a directory', async () => {
    const base = join(root, 'broken');
    await mkdir(join(base, '.keylease', 'sessions.json'), { recursive: true });
    const store = fileSessionStore(cwd, { env: { KEYLEASE_HOME: base } });

    await expect(store.load()).rejects.toMatchObject({ code: 'unreadable' });
    await expect(store.load()).rejects.toThrow(/Cannot read session store.*unreadable/);
  });

  it('surfaces a filesystem error without removing an existing file when the base is a file', async () => {
    const base = join(root, 'not a directory');
    await writeFile(base, 'keep me');
    const store = fileSessionStore(cwd, { env: { KEYLEASE_HOME: base } });

    await expect(store.save(session())).rejects.toThrow();
    expect(await readFile(base, 'utf8')).toBe('keep me');
  });

  it('uses KEYLEASE_HOME from process.env by default and restores it afterwards', async () => {
    const custom = join(root, 'process env store');
    await withKeyleaseHome(custom, async () => {
      await fileSessionStore(cwd).save(session({ leaseId: 'env-store' }));
      await expect(fileSessionStore(cwd).load()).resolves.toMatchObject({
        'weather-api': [{ leaseId: 'env-store' }],
      });
    });
    expect(process.env[KEYLEASE_HOME_ENV]).toBeUndefined();
    expect(await pathExists(join(custom, '.keylease', 'sessions.json'))).toBe(true);
  });

  it('makes sessions and doctor read the relocated store', async () => {
    const custom = join(root, 'relocated');
    await fileSessionStore(cwd, { env: { KEYLEASE_HOME: custom } }).save(
      session({ leaseId: 'moved-1' }),
    );

    await withKeyleaseHome(custom, async () => {
      const { io, out } = captureIo();
      const code = await sessionsCommand(
        { prune: false, json: true },
        io,
        { now: () => NOW_MS },
      );
      expect(code).toBe(0);
      expect(out.join('\n')).toContain('"lease_id": "moved-1"');
    });

    const { io: doctorIo, out: doctorOut } = captureIo();
    const doctorCode = await doctorCommand(
      { json: true },
      doctorIo,
      {
        env: { KEYLEASE_HOME: custom },
        config: {},
        now: () => NOW_MS,
        checkRpc: async () => undefined,
        checkContract: async () => undefined,
      },
    );
    expect(doctorCode).toBe(0);
    expect(doctorOut.join('\n')).toContain('1 stored lease, 1 active');
  });
});
