import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileSessionStore, type LeaseSession } from './lease.js';
import {
  exportSessionsCommand,
  importSessionsCommand,
  REDACTED_TOKEN,
  SESSION_EXPORT_VERSION,
  sessionsCommand,
  type SessionExportEnvelope,
} from './sessions.js';
import { run, type CliIo } from '../index.js';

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

function session(service: string, leaseId: string, expiresAt: number): LeaseSession {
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

  it('lists stored sessions in a table and supports JSON output', async () => {
    const store = fileSessionStore(dir);
    const priced = session('weather-api', 'lease-1', NOW + 60);
    priced.pricePaid = 10_000;
    priced.pricePerCall = 1_000;
    await store.saveAll({
      'weather-api': [priced],
      'maps-api': [session('maps-api', 'lease-2', NOW - 1)],
    });

    const table = captureIo();
    expect(
      await sessionsCommand({ prune: false, json: false }, table.io, {
        store,
        now: () => NOW * 1000,
      }),
    ).toBe(0);
    expect(table.out.join('\n')).toContain('SERVICE');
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
    expect(JSON.parse(json.out.join('\n'))).toEqual([
      { service: 'maps-api', lease_id: 'lease-2', expires_at: NOW - 1, status: 'expired' },
      {
        service: 'weather-api',
        lease_id: 'lease-1',
        price_paid: 10_000,
        price_per_call: 1_000,
        expires_at: NOW + 60,
        status: 'active',
      },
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
    }
  });
});

describe('exportSessionsCommand', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'keylease-export-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes non-expired sessions to stdout with redacted tokens by default', async () => {
    const store = fileSessionStore(dir);
    await store.saveAll({
      'weather-api': [session('weather-api', 'lease-active', NOW + 120)],
      'maps-api': [session('maps-api', 'lease-expired', NOW - 10)],
    });

    const { io, out, err } = captureIo();
    const code = await exportSessionsCommand(
      { includeTokens: false, json: false },
      io,
      { store, now: () => NOW * 1000 },
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    const envelope = JSON.parse(out.join('\n')) as SessionExportEnvelope;
    expect(envelope.version).toBe(SESSION_EXPORT_VERSION);
    expect(envelope.exportedAt).toBe(NOW);
    expect(envelope.tokensIncluded).toBe(false);
    expect(envelope.sessions).toHaveLength(1);
    expect(envelope.sessions[0]?.leaseId).toBe('lease-active');
    expect(envelope.sessions[0]?.token).toBe(REDACTED_TOKEN);
    expect(out.join('\n')).not.toContain('kls1.payload.signature');
  });

  it('includes raw tokens and prints a warning when --include-tokens is set', async () => {
    const store = fileSessionStore(dir);
    await store.save(session('weather-api', 'lease-active', NOW + 120));

    const { io, out, err } = captureIo();
    const code = await exportSessionsCommand(
      { includeTokens: true, json: false },
      io,
      { store, now: () => NOW * 1000 },
    );

    expect(code).toBe(0);
    expect(err.join('\n')).toContain('warning:');
    expect(err.join('\n')).toContain('--include-tokens');
    const envelope = JSON.parse(out.join('\n')) as SessionExportEnvelope;
    expect(envelope.tokensIncluded).toBe(true);
    expect(envelope.sessions[0]?.token).toBe('kls1.payload.signature');
  });

  it('supports --output <path> with strict 0600 permissions', async () => {
    const store = fileSessionStore(dir);
    await store.save(session('weather-api', 'lease-active', NOW + 120));
    const outputPath = join(dir, 'exports', 'sessions-export.json');

    const { io, out } = captureIo();
    const code = await exportSessionsCommand(
      { includeTokens: false, output: outputPath, json: false },
      io,
      { store, now: () => NOW * 1000 },
    );

    expect(code).toBe(0);
    expect(out.join('\n')).toContain('Exported 1 non-expired session');
    const content = await readFile(outputPath, 'utf8');
    const envelope = JSON.parse(content) as SessionExportEnvelope;
    expect(envelope.sessions).toHaveLength(1);
    expect(envelope.sessions[0]?.token).toBe(REDACTED_TOKEN);

    if (process.platform !== 'win32') {
      const mode = (await stat(outputPath)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it('refuses to write when permissions are wider than 0600', async () => {
    const store = fileSessionStore(dir);
    await store.save(session('weather-api', 'lease-active', NOW + 120));
    const outputPath = join(dir, 'wide.json');
    await writeFile(outputPath, 'old-contents', { mode: 0o644 });
    if (process.platform !== 'win32') {
      await chmod(outputPath, 0o644);
    }

    const { io } = captureIo();

    // 1. Existing target file with 0o644 permissions must be refused cleanly
    await expect(
      exportSessionsCommand(
        { includeTokens: false, output: outputPath, json: false },
        io,
        {
          store,
          now: () => NOW * 1000,
          stat: async () => ({ mode: 0o100644 }),
        },
      ),
    ).rejects.toThrow(/wider than 0600/);
    expect(await readFile(outputPath, 'utf8')).toBe('old-contents');

    // 2. Explicit mode wider than 0o600 must also be refused before writing
    await expect(
      exportSessionsCommand(
        { includeTokens: false, output: join(dir, 'bad-mode.json'), json: false, mode: 0o640 },
        io,
        { store, now: () => NOW * 1000 },
      ),
    ).rejects.toThrow(/wider than 0600/);

    // 3. On POSIX filesystems, real stat() rejects an existing 0o644 file
    if (process.platform !== 'win32') {
      await expect(
        exportSessionsCommand(
          { includeTokens: false, output: outputPath, json: false },
          io,
          { store, now: () => NOW * 1000 },
        ),
      ).rejects.toThrow(/wider than 0600/);
    }
  });
});

describe('importSessionsCommand', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'keylease-import-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('validates and imports non-expired sessions, reporting counts including skipped expired entries', async () => {
    const store = fileSessionStore(dir);
    await store.save(session('existing-api', 'lease-existing', NOW + 600));

    const envelope: SessionExportEnvelope = {
      version: SESSION_EXPORT_VERSION,
      exportedAt: NOW - 5,
      tokensIncluded: true,
      sessions: [
        session('weather-api', 'lease-new-1', NOW + 300),
        session('search-api', 'lease-new-2', NOW + 400),
        session('expired-api', 'lease-expired', NOW - 1),
      ],
    };
    const filePath = join(dir, 'import.json');
    await writeFile(filePath, JSON.stringify(envelope), 'utf8');

    const { io, out } = captureIo();
    const code = await importSessionsCommand(
      { file: filePath, replace: false, json: false },
      io,
      { store, now: () => NOW * 1000 },
    );

    expect(code).toBe(0);
    expect(out.join('\n')).toContain('Imported 2 sessions, replaced 0, skipped 1 expired.');

    const loaded = await store.load();
    expect(loaded['existing-api']).toHaveLength(1);
    expect(loaded['weather-api']?.[0]?.leaseId).toBe('lease-new-1');
    expect(loaded['search-api']?.[0]?.leaseId).toBe('lease-new-2');
    expect(loaded['expired-api']).toBeUndefined();
  });

  it('imports cleanly when local session store does not exist yet and supports --json', async () => {
    const store = fileSessionStore(dir);
    const envelope: SessionExportEnvelope = {
      version: SESSION_EXPORT_VERSION,
      exportedAt: NOW,
      tokensIncluded: false,
      sessions: [session('weather-api', 'lease-fresh', NOW + 300)],
    };
    const filePath = join(dir, 'fresh.json');
    await writeFile(filePath, JSON.stringify(envelope), 'utf8');

    const { io, out } = captureIo();
    expect(
      await importSessionsCommand({ file: filePath, replace: false, json: true }, io, {
        store,
        now: () => NOW * 1000,
      }),
    ).toBe(0);

    expect(JSON.parse(out.join('\n'))).toEqual({
      imported: 1,
      replaced: 0,
      skippedExpired: 0,
      total: 1,
    });
  });

  it('refuses to overwrite existing lease ids unless --replace is set', async () => {
    const store = fileSessionStore(dir);
    const original = session('weather-api', 'lease-42', NOW + 100);
    await store.save(original);

    const updated = { ...original, token: 'kls1.updated.sig', callsLimit: 99 };
    const filePath = join(dir, 'dup.json');
    await writeFile(
      filePath,
      JSON.stringify({
        version: SESSION_EXPORT_VERSION,
        exportedAt: NOW,
        tokensIncluded: true,
        sessions: [updated],
      }),
      'utf8',
    );

    const { io } = captureIo();
    await expect(
      importSessionsCommand({ file: filePath, replace: false, json: false }, io, {
        store,
        now: () => NOW * 1000,
      }),
    ).rejects.toThrow(/already exists.*--replace/);
    expect((await store.load())['weather-api']?.[0]?.token).toBe('kls1.payload.signature');

    const replaceIo = captureIo();
    expect(
      await importSessionsCommand({ file: filePath, replace: true, json: true }, replaceIo.io, {
        store,
        now: () => NOW * 1000,
      }),
    ).toBe(0);
    expect(JSON.parse(replaceIo.out.join('\n'))).toEqual({
      imported: 0,
      replaced: 1,
      skippedExpired: 0,
      total: 1,
    });
    expect((await store.load())['weather-api']?.[0]?.token).toBe('kls1.updated.sig');
  });

  it('rejects duplicate lease ids inside the same import file', async () => {
    const filePath = join(dir, 'internal-dup.json');
    await writeFile(
      filePath,
      JSON.stringify({
        version: SESSION_EXPORT_VERSION,
        exportedAt: NOW,
        tokensIncluded: false,
        sessions: [
          session('weather-api', 'lease-dup', NOW + 100),
          session('maps-api', 'lease-dup', NOW + 200),
        ],
      }),
      'utf8',
    );

    const { io } = captureIo();
    await expect(
      importSessionsCommand({ file: filePath, replace: true, json: false }, io, {
        store: fileSessionStore(dir),
        now: () => NOW * 1000,
      }),
    ).rejects.toThrow(/duplicate lease id "lease-dup"/);
  });

  it('rejects malformed JSON, invalid envelopes and invalid session fields', async () => {
    const store = fileSessionStore(dir);
    const { io } = captureIo();

    const invalidCases: Array<[string, string, RegExp]> = [
      ['malformed.json', '{not valid json', /malformed export JSON/],
      ['array.json', '[]', /JSON object/],
      [
        'bad-version.json',
        JSON.stringify({ version: 99, exportedAt: NOW, tokensIncluded: false, sessions: [] }),
        /unsupported export envelope version/,
      ],
      [
        'bad-sessions-type.json',
        JSON.stringify({ version: 1, exportedAt: NOW, tokensIncluded: false, sessions: {} }),
        /"sessions" must be an array/,
      ],
      [
        'bad-field.json',
        JSON.stringify({
          version: 1,
          exportedAt: NOW,
          tokensIncluded: false,
          sessions: [{ ...session('weather-api', 'lease-1', NOW + 10), callsLimit: 0 }],
        }),
        /"callsLimit" must be a positive integer/,
      ],
      [
        'missing-service.json',
        JSON.stringify({
          version: 1,
          exportedAt: NOW,
          tokensIncluded: false,
          sessions: [{ ...session('', 'lease-1', NOW + 10) }],
        }),
        /"service" must be a non-empty string/,
      ],
    ];

    for (const [filename, content, pattern] of invalidCases) {
      const target = join(dir, filename);
      await writeFile(target, content, 'utf8');
      await expect(
        importSessionsCommand({ file: target, replace: false, json: false }, io, {
          store,
          now: () => NOW * 1000,
        }),
      ).rejects.toThrow(pattern);
    }
  });
});
