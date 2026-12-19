import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { ContractCallError, LeaseNotFoundError } from '../client/soroban.js';
import {
  confirmLifecycleAction,
  releaseCommand,
  revokeCommand,
  settleCommand,
  useCallCommand,
} from './lifecycle.js';
import type { LeaseState } from '../client/soroban.js';
import type { CliIo } from '../index.js';

const consumer = Keypair.random();

function captureIo(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (line = '') => out.push(line), err: (line = '') => err.push(line) } };
}

function lease(overrides: Partial<LeaseState> = {}): LeaseState {
  return {
    leaseId: '42',
    service: 'weather-api',
    provider: 'GB6NFD3JZ2ZQY5Q7JQZ3QZ3QZ3QZ3QZ3QZ3QZ3QZ3QZ3QZ3QZ3QZ3QZ',
    consumer: consumer.publicKey(),
    callsLimit: 10,
    callsUsed: 4,
    expiresAt: 1_700_000_000,
    active: false,
    settled: true,
    pricePaid: 10_000,
    ...overrides,
  };
}

describe('settleCommand', () => {
  it('settles every requested lease and reports a summary table', async () => {
    const { io, out } = captureIo();
    const seen: Array<{ leaseId: string; signer: string }> = [];

    const code = await settleCommand(
      { lease: ['42', '43'], secret: consumer.secret(), json: false },
      io,
      {
        createClient: () => ({
          settle: async (leaseId: string, signer: Keypair) => {
            seen.push({ leaseId, signer: signer.publicKey() });
            return lease({ leaseId });
          },
        }),
      },
    );

    expect(code).toBe(0);
    expect(seen).toEqual([
      { leaseId: '42', signer: consumer.publicKey() },
      { leaseId: '43', signer: consumer.publicKey() },
    ]);
    const text = out.join('\n');
    expect(text).toContain('LEASE ID');
    expect(text).toContain('42        settled');
    expect(text).toContain('4000      6000');
    expect(text).toContain('43        settled');
  });

  it('supports --json', async () => {
    const { io, out } = captureIo();
    await settleCommand({ lease: ['42'], secret: consumer.secret(), json: true }, io, {
      createClient: () => ({ settle: async () => lease() }),
    });
    const parsed = JSON.parse(out.join('\n')) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ status: 'settled', leaseId: '42' });
  });

  it('continues past already-settled leases and reports other failures', async () => {
    const { io, out } = captureIo();
    const seen: string[] = [];

    const code = await settleCommand(
      { lease: ['old', 'ready', 'broken'], secret: consumer.secret(), json: true },
      io,
      {
        createClient: () => ({
          settle: async (leaseId) => {
            seen.push(leaseId);
            if (leaseId === 'old') throw new ContractCallError('settle', 9, 'AlreadySettled');
            if (leaseId === 'broken') throw new Error('RPC unavailable');
            return lease({ leaseId });
          },
        }),
      },
    );

    expect(code).toBe(1);
    expect(seen).toEqual(['old', 'ready', 'broken']);
    expect(JSON.parse(out.join('\n'))).toMatchObject([
      { leaseId: 'old', status: 'already_settled' },
      { leaseId: 'ready', status: 'settled' },
      { leaseId: 'broken', status: 'failed', error: 'RPC unavailable' },
    ]);
  });

  it('de-duplicates lease ids before submitting transactions', async () => {
    const { io, out } = captureIo();
    const seen: string[] = [];
    await settleCommand(
      { lease: ['1', '1,2', '2'], secret: consumer.secret(), json: true },
      io,
      {
        createClient: () => ({
          settle: async (leaseId) => {
            seen.push(leaseId);
            return lease({ leaseId });
          },
        }),
      },
    );

    expect(seen).toEqual(['1', '2']);
    expect(JSON.parse(out.join('\n'))).toHaveLength(2);
  });

  it('rejects an invalid secret before touching the chain', async () => {
    const { io } = captureIo();
    await expect(
      settleCommand({ lease: '42', secret: 'nope', json: false }, io, {
        createClient: () => ({ settle: async () => lease() }),
      }),
    ).rejects.toThrow(/Stellar secret seed/);
  });
});

describe('useCallCommand', () => {
  it('commits calls with the gateway signer and reports the updated counters', async () => {
    const { io, out } = captureIo();
    const seen: Array<{ leaseId: string; count: number; signer: string }> = [];

    const code = await useCallCommand(
      { lease: '42', count: 3, secret: consumer.secret(), json: false },
      io,
      {
        createClient: () => ({
          useCalls: async (leaseId: string, count: number, gateway: Keypair) => {
            seen.push({ leaseId, count, signer: gateway.publicKey() });
            return lease({ leaseId, callsUsed: 7 });
          },
        }),
      },
    );

    expect(code).toBe(0);
    expect(seen).toEqual([{ leaseId: '42', count: 3, signer: consumer.publicKey() }]);
    expect(out.join('\n')).toContain('calls used  : 7/10');
  });

  it('supports --json with the updated calls_used and calls_limit', async () => {
    const { io, out } = captureIo();
    await useCallCommand(
      { lease: '42', count: 2, secret: consumer.secret(), json: true },
      io,
      { createClient: () => ({ useCalls: async () => lease({ callsUsed: 6 }) }) },
    );

    expect(JSON.parse(out.join('\n'))).toMatchObject({
      lease_id: '42',
      committed: 2,
      calls_used: 6,
      calls_limit: 10,
      remaining_calls: 4,
    });
  });

  it('explains an expired lease instead of surfacing the raw contract error', async () => {
    const { io } = captureIo();
    await expect(
      useCallCommand({ lease: '42', count: 1, secret: consumer.secret(), json: false }, io, {
        createClient: () => ({
          useCalls: async () => {
            throw new ContractCallError('use_call', 7, 'LeaseExpired');
          },
        }),
      }),
    ).rejects.toThrow(/lease 42 has expired/);
  });

  it('explains when the signer is not the registered gateway', async () => {
    const { io } = captureIo();
    await expect(
      useCallCommand({ lease: '42', count: 1, secret: consumer.secret(), json: false }, io, {
        createClient: () => ({
          useCalls: async () => {
            throw new ContractCallError('use_call', 14, 'Unauthorized');
          },
        }),
      }),
    ).rejects.toThrow(/not the registered gateway/);
  });

  it('explains an auth failure reported without a contract code', async () => {
    const { io } = captureIo();
    await expect(
      useCallCommand({ lease: '42', count: 1, secret: consumer.secret(), json: false }, io, {
        createClient: () => ({
          useCalls: async () => {
            throw new ContractCallError('use_call', null, 'invoke_host_function auth failed');
          },
        }),
      }),
    ).rejects.toThrow(/require_auth|not the registered gateway/);
  });

  it('rejects an invalid secret before touching the chain', async () => {
    const { io } = captureIo();
    await expect(
      useCallCommand({ lease: '42', count: 1, secret: 'nope', json: false }, io, {
        createClient: () => ({ useCalls: async () => lease() }),
      }),
    ).rejects.toThrow(/Stellar secret seed/);
  });
});

describe('revokeCommand', () => {
  it('submits revoke and renders the refund', async () => {
    const { io, out } = captureIo();
    const code = await revokeCommand(
    { lease: '42', secret: consumer.secret(), json: false },
      io,
      { createClient: () => ({ revoke: async () => lease({ callsUsed: 1 }) }) },
    );

    expect(code).toBe(0);
    expect(out.join('\n')).toContain('42        revoked');
    expect(out.join('\n')).toContain('9000');
  });
});

describe('releaseCommand', () => {
  it('submits revoke_expired_lease and renders the refund', async () => {
    const { io, out } = captureIo();
    const code = await releaseCommand(
      { lease: '42', secret: consumer.secret(), json: false },
      io,
      {
        createClient: () => ({
          release: async () => ({
            leaseId: '42',
            refunded: 8000,
            txHash: '0xabc123',
            lease: lease({ callsUsed: 2 }),
          }),
        }),
      },
    );

    expect(code).toBe(0);
    expect(out.join('\n')).toContain('Lease 42 released');
    expect(out.join('\n')).toContain('refunded : 8000');
    expect(out.join('\n')).toContain('txHash   : 0xabc123');
  });

  it('supports --json and returns { leaseId, refunded, txHash }', async () => {
    const { io, out } = captureIo();
    const code = await releaseCommand(
      { lease: '42', secret: consumer.secret(), json: true },
      io,
      {
        createClient: () => ({
          release: async () => ({
            leaseId: '42',
            refunded: 8000,
            txHash: '0xabc123',
            lease: lease({ callsUsed: 2 }),
          }),
        }),
      },
    );

    expect(code).toBe(0);
    const parsed = JSON.parse(out.join('\n')) as Record<string, unknown>;
    expect(parsed).toEqual({
      leaseId: '42',
      refunded: 8000,
      txHash: '0xabc123',
    });
  });

  it('throws CliError with lease_not_expired when lease has not expired yet', async () => {
    const { io } = captureIo();
    await expect(
      releaseCommand(
        { lease: '42', secret: consumer.secret(), json: false },
        io,
        {
          createClient: () => ({
            release: async () => {
              throw new ContractCallError('revoke_expired_lease', 8, 'Error(8)');
            },
          }),
        },
      ),
    ).rejects.toMatchObject({
      code: 'lease_not_expired',
    });
  });

  it('throws CliError with lease_not_found when lease does not exist', async () => {
    const { io } = captureIo();
    await expect(
      releaseCommand(
        { lease: '999', secret: consumer.secret(), json: false },
        io,
        {
          createClient: () => ({
            release: async () => {
              throw new LeaseNotFoundError('999');
            },
          }),
        },
      ),
    ).rejects.toMatchObject({
      code: 'lease_not_found',
    });
  });

  it('throws CliError with auth_failure when consumer authorization fails', async () => {
    const { io } = captureIo();
    await expect(
      releaseCommand(
        { lease: '42', secret: consumer.secret(), json: false },
        io,
        {
          createClient: () => ({
            release: async () => {
              throw new ContractCallError('revoke_expired_lease', 14, 'Error(14)');
            },
          }),
        },
      ),
    ).rejects.toMatchObject({
      code: 'auth_failure',
    });
  });

  it('rejects an invalid secret before touching the chain with auth_failure', async () => {
    const { io } = captureIo();
    await expect(
      releaseCommand({ lease: '42', secret: 'bad-secret', json: false }, io, {
        createClient: () => ({
          release: async () => ({
            leaseId: '42',
            refunded: 0,
            txHash: '',
            lease: lease(),
          }),
        }),
      }),
    ).rejects.toMatchObject({
      code: 'auth_failure',
    });
  });
});


describe('lifecycle confirmation prompts', () => {
  it('asks before settling and shows the lease id, service and action', async () => {
    const { io, out } = captureIo();
    const asked: string[] = [];
    const settled: string[] = [];

    const code = await settleCommand(
      { lease: '42', secret: consumer.secret(), json: false },
      io,
      {
        isInteractive: () => true,
        ask: async (question) => {
          asked.push(question);
          return 'y';
        },
        lookupService: async () => 'weather-api',
        createClient: () => ({
          settle: async (leaseId: string) => {
            settled.push(leaseId);
            return lease({ leaseId });
          },
        }),
      },
    );

    expect(code).toBe(0);
    expect(settled).toEqual(['42']);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('Settle');
    expect(asked[0]).toContain('lease 42');
    expect(asked[0]).toContain('weather-api');
    expect(out.join('\n')).toContain('42        settled');
  });

  it('cancels safely when the user declines', async () => {
    const { io, out } = captureIo();
    let invoked = false;

    const code = await settleCommand(
      { lease: '42', secret: consumer.secret(), json: false },
      io,
      {
        isInteractive: () => true,
        ask: async () => 'n',
        lookupService: async () => 'weather-api',
        createClient: () => ({
          settle: async () => {
            invoked = true;
            return lease();
          },
        }),
      },
    );

    expect(code).toBe(0);
    expect(invoked).toBe(false);
    const text = out.join('\n');
    expect(text).toContain('42        cancelled');
    expect(text).toContain('declined by user');
  });

  it('reports a declined lease as cancelled in JSON without calling the chain', async () => {
    const { io, out } = captureIo();
    let invoked = false;

    const code = await revokeCommand(
      { lease: '42', secret: consumer.secret(), json: true },
      io,
      {
        isInteractive: () => true,
        ask: async () => '',
        lookupService: async () => 'weather-api',
        createClient: () => ({
          revoke: async () => {
            invoked = true;
            return lease();
          },
        }),
      },
    );

    expect(code).toBe(0);
    expect(invoked).toBe(false);
    expect(JSON.parse(out.join('\n'))).toMatchObject([{ leaseId: '42', status: 'cancelled' }]);
  });

  it('skips the prompt with --yes', async () => {
    const { io } = captureIo();
    let asked = false;
    const settled: string[] = [];

    const code = await settleCommand(
      { lease: ['42', '43'], secret: consumer.secret(), json: true, yes: true },
      io,
      {
        isInteractive: () => true,
        ask: async () => {
          asked = true;
          return 'n';
        },
        createClient: () => ({
          settle: async (leaseId: string) => {
            settled.push(leaseId);
            return lease({ leaseId });
          },
        }),
      },
    );

    expect(code).toBe(0);
    expect(asked).toBe(false);
    expect(settled).toEqual(['42', '43']);
  });

  it('proceeds without a prompt when stdin or stdout is not a TTY', async () => {
    const { io } = captureIo();
    let asked = false;
    const revoked: string[] = [];

    const code = await revokeCommand(
      { lease: '42', secret: consumer.secret(), json: false },
      io,
      {
        isInteractive: () => false,
        ask: async () => {
          asked = true;
          return 'n';
        },
        createClient: () => ({
          revoke: async (leaseId: string) => {
            revoked.push(leaseId);
            return lease({ leaseId });
          },
        }),
      },
    );

    expect(code).toBe(0);
    expect(asked).toBe(false);
    expect(revoked).toEqual(['42']);
  });

  it('falls back to the client lease lookup for the prompt service', async () => {
    const { io } = captureIo();
    const asked: string[] = [];

    await settleCommand(
      { lease: '42', secret: consumer.secret(), json: true },
      io,
      {
        isInteractive: () => true,
        ask: async (question) => {
          asked.push(question);
          return 'yes';
        },
        createClient: () => ({
          getLeaseState: async () => lease(),
          settle: async () => lease(),
        }),
      },
    );

    expect(asked[0]).toContain('weather-api');
  });

  it('shows the action and service for revoke', async () => {
    const { io } = captureIo();
    const asked: string[] = [];

    await revokeCommand(
      { lease: '42', secret: consumer.secret(), json: false },
      io,
      {
        isInteractive: () => true,
        ask: async (question) => {
          asked.push(question);
          return 'y';
        },
        lookupService: async () => 'maps-api',
        createClient: () => ({ revoke: async () => lease() }),
      },
    );

    expect(asked[0]).toContain('Revoke');
    expect(asked[0]).toContain('maps-api');
  });
});

describe('confirmLifecycleAction', () => {
  it('accepts only y or yes', async () => {
    for (const answer of ['y', 'Y', 'yes', 'YES', ' yes ']) {
      await expect(
        confirmLifecycleAction(
          { action: 'settle', leaseId: '42', service: 'weather-api' },
          { isInteractive: () => true, ask: async () => answer },
        ),
      ).resolves.toBe(true);
    }
    for (const answer of ['', 'n', 'no', 'nah']) {
      await expect(
        confirmLifecycleAction(
          { action: 'settle', leaseId: '42', service: 'weather-api' },
          { isInteractive: () => true, ask: async () => answer },
        ),
      ).resolves.toBe(false);
    }
  });

  it('proceeds without prompting when the terminal is not interactive', async () => {
    await expect(
      confirmLifecycleAction(
        { action: 'revoke', leaseId: '42', service: undefined },
        {
          isInteractive: () => false,
          ask: async () => {
            throw new Error('should not prompt');
          },
        },
      ),
    ).resolves.toBe(true);
  });
});
