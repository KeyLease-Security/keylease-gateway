import { describe, expect, it, vi } from 'vitest';
import { CliError, run, type CliIo } from '../index.js';
import { servicesCommand, type ServicesArgs } from './services.js';
import { ContractCallError, type ServiceState } from '../client/soroban.js';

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

function service(service: string, active: boolean, pricePerCall: number): ServiceState {
  return {
    service,
    provider: 'GPROVIDER',
    pricePerCall,
    active,
    leaseCount: 3,
  };
}

function args(overrides: Partial<ServicesArgs> = {}): ServicesArgs {
  return { start: 0, limit: 50, json: false, ...overrides };
}

describe('servicesCommand', () => {
  it('uses --start and --limit to fetch one page and prints a table', async () => {
    const listServices = vi.fn(async () => ['weather-api', 'maps-api']);
    const getService = vi.fn(async (id: string) =>
      id === 'weather-api'
        ? service('weather-api', true, 1_000)
        : service('maps-api', false, 2_500),
    );
    const { io, out, err } = captureIo();

    expect(
      await servicesCommand(args({ start: 2, limit: 2 }), io, {
        createClient: () => ({ listServices, getService }),
      }),
    ).toBe(0);
    expect(listServices).toHaveBeenCalledWith(2, 2);
    expect(getService).toHaveBeenCalledWith('weather-api');
    expect(getService).toHaveBeenCalledWith('maps-api');
    expect(err).toEqual([]);
    const text = out.join('\n');
    expect(text).toContain('SERVICE');
    expect(text).toContain('ACTIVE');
    expect(text).toContain('PRICE/CALL');
    expect(out[1]).toMatch(/^weather-api\s+GPROVIDER\s+yes\s+1000$/);
    expect(out[2]).toMatch(/^maps-api\s+GPROVIDER\s+no\s+2500$/);
  });

  it('prints a JSON page with details for each service', async () => {
    const { io, out } = captureIo();
    expect(
      await servicesCommand(args({ start: 1, limit: 5, json: true }), io, {
        createClient: () => ({
          listServices: async () => ['weather-api'],
          getService: async () => service('weather-api', true, 1_000),
        }),
      }),
    ).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual({
      start: 1,
      limit: 5,
      services: [
        {
          service: 'weather-api',
          provider: 'GPROVIDER',
          active: true,
          price_per_call: 1_000,
          lease_count: 3,
        },
      ],
    });
  });

  it('handles an empty registry cleanly', async () => {
    const client = {
      listServices: async () => [],
      getService: async () => service('unused', true, 1),
    };
    const table = captureIo();
    expect(await servicesCommand(args(), table.io, { createClient: () => client })).toBe(0);
    expect(table.out).toEqual(['(no services registered)']);

    const json = captureIo();
    expect(
      await servicesCommand(args({ json: true }), json.io, { createClient: () => client }),
    ).toBe(0);
    expect(JSON.parse(json.out.join('\n'))).toEqual({ start: 0, limit: 50, services: [] });
  });

  it('validates --start and --limit even when called directly', async () => {
    const client = {
      listServices: async () => [],
      getService: async () => service('unused', true, 1),
    };
    for (const bad of [
      args({ start: -1 }),
      args({ start: 1.5 }),
      args({ limit: 0 }),
      args({ limit: 51 }),
      args({ limit: Number.NaN }),
    ]) {
      await expect(
        servicesCommand(bad, captureIo().io, { createClient: () => client }),
      ).rejects.toBeInstanceOf(CliError);
    }
  });

  it('surfaces an RPC error with exit code 1 and a JSON error when --json is set', async () => {
    const rpcError = new Error('rpc unavailable');
    await expect(
      servicesCommand(args(), captureIo().io, {
        createClient: () => ({
          listServices: async () => {
            throw rpcError;
          },
          getService: async () => service('unused', true, 1),
        }),
      }),
    ).rejects.toThrow('rpc unavailable');

    const { io, out, err } = captureIo();
    const code = await run(['services', '--json'], io, {
      services: {
        createClient: () => ({
          listServices: async () => {
            throw new ContractCallError('list_services', null, 'rpc unavailable');
          },
          getService: async () => service('unused', true, 1),
        }),
      },
    });
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(JSON.parse(err.join('\n')).error.code).toBe('internal_error');
  });
});
