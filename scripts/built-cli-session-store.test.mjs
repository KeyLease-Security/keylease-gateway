import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionStoreError, fileSessionStore } from '../packages/cli/dist/commands/lease.js';

describe('built CLI session storage', () => {
  it.each(['missing', 'corrupt', 'unreadable', 'locked'])('preserves a typed %s error in emitted JavaScript', code => {
    const error = new SessionStoreError(code, '/example/sessions.json');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('SessionStoreError');
    expect(error.code).toBe(code);
    expect(error.message).toContain(code);
  });
  it('creates the first private session file after a missing-store error', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keylease-built-store-'));
    try {
      const store = fileSessionStore(dir);
      await expect(store.load()).rejects.toMatchObject({ code: 'missing' });
      const session = { service: 'weather-api', leaseId: '1', consumer: 'public-test-consumer', token: 'test-only-token', callsLimit: 1, issuedAt: 1700000000, expiresAt: 1700000600, txHash: null, network: 'testnet' };
      await store.save(session);
      expect(await store.load()).toEqual({ 'weather-api': [session] });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
