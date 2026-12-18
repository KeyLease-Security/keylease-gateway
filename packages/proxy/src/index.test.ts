import { describe, expect, it } from 'vitest';
import {
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_CACHE_TTL_MS,
  MAX_QUOTA_BATCH,
  MAX_QUOTA_FLUSH_MS,
  ProxyConfigError,
  attachSignalHandlers,
  describeConfig,
  providerFromClient,
  quotaSinkFrom,
  resolveConfig,
} from './index.js';

const base = { KEYLEASE_UPSTREAM_URL: 'https://api.example.com' } as const;

describe('resolveConfig KEYLEASE_CACHE_TTL_MS bounds', () => {
  it('defaults to 30 seconds', () => {
    expect(resolveConfig(base).cacheTtlMs).toBe(30_000);
  });

  it('accepts the documented upper bound', () => {
    expect(
      resolveConfig({ ...base, KEYLEASE_CACHE_TTL_MS: String(MAX_CACHE_TTL_MS) }).cacheTtlMs,
    ).toBe(MAX_CACHE_TTL_MS);
  });

  it('rejects zero, negative, non-numeric, fractional and over-limit values', () => {
    for (const bad of ['0', '-1', 'soon', '12.5', String(MAX_CACHE_TTL_MS + 1)]) {
      expect(() => resolveConfig({ ...base, KEYLEASE_CACHE_TTL_MS: bad })).toThrow(
        ProxyConfigError,
      );
    }
    expect(() => resolveConfig({ ...base, KEYLEASE_CACHE_TTL_MS: '30000000' })).toThrow(
      /KEYLEASE_CACHE_TTL_MS/,
    );
  });
});

describe('resolveConfig quota bounds', () => {
  it('uses the same bounded helper for the flush interval and batch size', () => {
    expect(resolveConfig(base).quotaBatch).toBe(50);
    expect(resolveConfig(base).quotaFlushMs).toBe(10_000);
    expect(
      resolveConfig({
        ...base,
        KEYLEASE_QUOTA_BATCH: String(MAX_QUOTA_BATCH),
        KEYLEASE_QUOTA_FLUSH_MS: String(MAX_QUOTA_FLUSH_MS),
      }),
    ).toMatchObject({ quotaBatch: MAX_QUOTA_BATCH, quotaFlushMs: MAX_QUOTA_FLUSH_MS });
  });

  it('rejects out-of-range quota settings', () => {
    for (const [name, value] of [
      ['KEYLEASE_QUOTA_BATCH', '0'],
      ['KEYLEASE_QUOTA_BATCH', '-5'],
      ['KEYLEASE_QUOTA_BATCH', 'many'],
      ['KEYLEASE_QUOTA_BATCH', String(MAX_QUOTA_BATCH + 1)],
      ['KEYLEASE_QUOTA_FLUSH_MS', '0'],
      ['KEYLEASE_QUOTA_FLUSH_MS', '-5'],
      ['KEYLEASE_QUOTA_FLUSH_MS', 'soon'],
      ['KEYLEASE_QUOTA_FLUSH_MS', String(MAX_QUOTA_FLUSH_MS + 1)],
    ] as const) {
      expect(() => resolveConfig({ ...base, [name]: value })).toThrow(ProxyConfigError);
    }
  });
});

describe('resolveConfig inbound timeouts', () => {
  it('defaults keep-alive and request timeouts', () => {
    const config = resolveConfig(base);
    expect(config.keepAliveTimeoutMs).toBe(DEFAULT_KEEP_ALIVE_TIMEOUT_MS);
    expect(config.requestTimeoutMs).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
  });

  it('parses positive timeout values', () => {
    const config = resolveConfig({
      ...base,
      KEYLEASE_KEEP_ALIVE_TIMEOUT_MS: '15000',
      KEYLEASE_REQUEST_TIMEOUT_MS: '2500',
    });
    expect(config.keepAliveTimeoutMs).toBe(15_000);
    expect(config.requestTimeoutMs).toBe(2_500);
  });

  it('rejects zero, negative and non-numeric timeouts', () => {
    for (const bad of ['0', '-100', 'later', '1.5']) {
      expect(() =>
        resolveConfig({ ...base, KEYLEASE_KEEP_ALIVE_TIMEOUT_MS: bad }),
      ).toThrow(ProxyConfigError);
      expect(() => resolveConfig({ ...base, KEYLEASE_REQUEST_TIMEOUT_MS: bad })).toThrow(
        ProxyConfigError,
      );
    }
  });
});

describe('resolveConfig CORS allowlists', () => {
  it('defaults to any origin with a conservative header allowlist', () => {
    const { cors } = resolveConfig(base);
    expect(cors.allowedOrigins).toEqual(['*']);
    expect(cors.allowedHeaders).toEqual(['authorization', 'content-type', 'x-request-id']);
    expect(cors.allowedMethods).toContain('OPTIONS');
    expect(cors.allowCredentials).toBe(false);
    expect(cors.maxAgeSeconds).toBe(600);
  });

  it('normalises explicit origins and lowercases header names', () => {
    const { cors } = resolveConfig({
      ...base,
      KEYLEASE_CORS_ALLOWED_ORIGINS: 'https://app.example.com/, https://admin.example.com',
      KEYLEASE_CORS_ALLOWED_HEADERS: 'Authorization, Content-Type',
      KEYLEASE_CORS_MAX_AGE_SECONDS: '30',
    });
    expect(cors.allowedOrigins).toEqual([
      'https://app.example.com',
      'https://admin.example.com',
    ]);
    expect(cors.allowedHeaders).toEqual(['authorization', 'content-type']);
    expect(cors.maxAgeSeconds).toBe(30);
  });

  it('lets credentials use explicit origins only', () => {
    const { cors } = resolveConfig({
      ...base,
      KEYLEASE_CORS_ALLOWED_ORIGINS: 'https://app.example.com',
      KEYLEASE_CORS_ALLOW_CREDENTIALS: 'true',
    });
    expect(cors.allowCredentials).toBe(true);
    expect(cors.allowedOrigins).toEqual(['https://app.example.com']);
  });

  it('rejects a wildcard origin combined with credentials', () => {
    expect(() =>
      resolveConfig({ ...base, KEYLEASE_CORS_ALLOW_CREDENTIALS: 'true' }),
    ).toThrow(ProxyConfigError);
    expect(() =>
      resolveConfig({
        ...base,
        KEYLEASE_CORS_ALLOW_CREDENTIALS: 'true',
        KEYLEASE_CORS_ALLOWED_ORIGINS: '*',
      }),
    ).toThrow(ProxyConfigError);
  });

  it('rejects malformed origins, headers and max-age values', () => {
    for (const origins of ['not-an-origin', '*, https://app.example.com']) {
      expect(() =>
        resolveConfig({ ...base, KEYLEASE_CORS_ALLOWED_ORIGINS: origins }),
      ).toThrow(ProxyConfigError);
    }
    for (const headers of ['bad header', '*, authorization']) {
      expect(() =>
        resolveConfig({ ...base, KEYLEASE_CORS_ALLOWED_HEADERS: headers }),
      ).toThrow(ProxyConfigError);
    }
    for (const maxAge of ['-1', 'soon', '90000']) {
      expect(() =>
        resolveConfig({ ...base, KEYLEASE_CORS_MAX_AGE_SECONDS: maxAge }),
      ).toThrow(ProxyConfigError);
    }
  });

  it('accepts a zero max-age', () => {
    expect(
      resolveConfig({ ...base, KEYLEASE_CORS_MAX_AGE_SECONDS: '0' }).cors.maxAgeSeconds,
    ).toBe(0);
  });
});

describe('resolveConfig core validation', () => {
  it('requires a valid upstream URL', () => {
    expect(() => resolveConfig({})).toThrow(/KEYLEASE_UPSTREAM_URL is required/);
    expect(() => resolveConfig({ KEYLEASE_UPSTREAM_URL: 'not a url' })).toThrow(
      /is not a valid URL/,
    );
  });

  it('validates PORT and keeps host defaults configurable', () => {
    expect(resolveConfig(base).port).toBe(8080);
    expect(resolveConfig(base).host).toBe('0.0.0.0');
    expect(resolveConfig({ ...base, PORT: '0', HOST: '127.0.0.1' })).toMatchObject({
      port: 0,
      host: '127.0.0.1',
    });
    for (const bad of ['-1', '65536', 'abc', '1.5']) {
      expect(() => resolveConfig({ ...base, PORT: bad })).toThrow(ProxyConfigError);
    }
  });

  it('parses boolean flags, forward headers and trust proxy values', () => {
    const config = resolveConfig({
      ...base,
      KEYLEASE_FORWARD_AUTH: 'true',
      KEYLEASE_FORWARD_HEADERS: 'X-Trace-Id, , X-Custom ',
      KEYLEASE_METRICS_ENABLED: 'true',
      KEYLEASE_TRUST_PROXY: '2',
    });
    expect(config).toMatchObject({
      forwardAuthorization: true,
      forwardHeaders: ['x-trace-id', 'x-custom'],
      metricsEnabled: true,
      trustProxy: 2,
      gatewaySecret: null,
      serviceId: undefined,
    });
    expect(resolveConfig({ ...base, KEYLEASE_TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    expect(resolveConfig({ ...base, KEYLEASE_TRUST_PROXY: '0' }).trustProxy).toBe(false);
    expect(resolveConfig({ ...base, KEYLEASE_TRUST_PROXY: 'false' }).trustProxy).toBe(false);
    expect(
      resolveConfig({ ...base, KEYLEASE_TRUST_PROXY: '10.0.0.1, 192.168.0.0/16' }).trustProxy,
    ).toEqual(['10.0.0.1', '192.168.0.0/16']);
    expect(() => resolveConfig({ ...base, KEYLEASE_TRUST_PROXY: 'bad, value' })).toThrow(
      ProxyConfigError,
    );
  });

  it('validates numeric limits and accepts zero for non-negative settings', () => {
    expect(
      resolveConfig({
        ...base,
        KEYLEASE_MAX_INFLIGHT: '0',
        KEYLEASE_RATE_LIMIT_PER_MINUTE: '0',
        KEYLEASE_CIRCUIT_BREAKER_THRESHOLD: '0',
        KEYLEASE_SERVICE_ID: '  weather-api  ',
      }),
    ).toMatchObject({
      maxInFlight: 0,
      rateLimitPerMinute: 0,
      circuitBreakerThreshold: 0,
      serviceId: 'weather-api',
    });
    expect(resolveConfig({ ...base, KEYLEASE_SERVICE_ID: '   ' }).serviceId).toBeUndefined();
    for (const [name, bad] of [
      ['KEYLEASE_MAX_BODY_BYTES', '0'],
      ['KEYLEASE_MAX_INFLIGHT', '-1'],
      ['KEYLEASE_MAX_INFLIGHT', 'many'],
      ['KEYLEASE_RATE_LIMIT_PER_MINUTE', '-1'],
      ['KEYLEASE_RATE_LIMIT_PER_MINUTE', ''],
      ['KEYLEASE_CIRCUIT_BREAKER_THRESHOLD', '-1'],
      ['KEYLEASE_CIRCUIT_BREAKER_COOLDOWN_MS', '0'],
      ['KEYLEASE_SHUTDOWN_TIMEOUT_MS', '0'],
    ] as const) {
      expect(() => resolveConfig({ ...base, [name]: bad })).toThrow(ProxyConfigError);
    }
  });

  it('maps both upstream and inbound request timeout variables', () => {
    expect(
      resolveConfig({
        ...base,
        KEYLEASE_UPSTREAM_TIMEOUT_MS: '0',
        KEYLEASE_REQUEST_TIMEOUT_MS: '2500',
      }).requestTimeoutMs,
    ).toBe(0);
    expect(
      resolveConfig({ ...base, KEYLEASE_UPSTREAM_TIMEOUT_MS: '1200' }).requestTimeoutMs,
    ).toBe(1200);
    expect(() =>
      resolveConfig({
        ...base,
        KEYLEASE_UPSTREAM_TIMEOUT_MS: '1200',
        KEYLEASE_REQUEST_TIMEOUT_MS: '99999999',
      }),
    ).toThrow(/KEYLEASE_REQUEST_TIMEOUT_MS/);
    expect(() =>
      resolveConfig({ ...base, KEYLEASE_UPSTREAM_TIMEOUT_MS: 'soon' }),
    ).toThrow(/KEYLEASE_UPSTREAM_TIMEOUT_MS/);
  });
});

describe('describeConfig', () => {
  it('redacts credentials, query strings and secrets', () => {
    const config = resolveConfig({
      ...base,
      KEYLEASE_UPSTREAM_URL: 'https://user:pass@api.example.com:8443/v1?token=secret#frag',
      KEYLEASE_GATEWAY_SECRET: 'S-secret',
    });
    const described = describeConfig(config);
    expect(described['upstream']).toBe('https://api.example.com:8443/v1');
    expect(described['onChainQuotaCommits']).toBe(true);
    expect(JSON.stringify(described)).not.toContain('pass');
    expect(JSON.stringify(described)).not.toContain('secret');
  });
});

describe('providerFromClient', () => {
  it('delegates lease lookups to the client', async () => {
    const provider = providerFromClient({
      getLeaseState: async (leaseId) => ({ leaseId }) as never,
    });
    await expect(provider.getLeaseState('42')).resolves.toMatchObject({ leaseId: '42' });
  });
});

describe('quotaSinkFrom', () => {
  it('returns undefined without a gateway secret and rejects invalid seeds', () => {
    const client = { useCalls: async () => ({}) as never };
    expect(quotaSinkFrom(client, { gatewaySecret: null, quotaBatch: 50, quotaFlushMs: 10_000 })).toBeUndefined();
    expect(() =>
      quotaSinkFrom(client, { gatewaySecret: 'not-a-seed', quotaBatch: 50, quotaFlushMs: 10_000 }),
    ).toThrow(/KEYLEASE_GATEWAY_SECRET/);
  });

  it('builds a sink for a valid gateway secret', async () => {
    const { Keypair } = await import('@stellar/stellar-sdk');
    const sink = quotaSinkFrom(
      { useCalls: async () => ({}) as never },
      { gatewaySecret: Keypair.random().secret(), quotaBatch: 5, quotaFlushMs: 10_000 },
    );
    expect(sink).toBeDefined();
    await sink?.close();
  });
});

describe('attachSignalHandlers', () => {
  it('drains once, exits with the outcome, and removes its listeners', async () => {
    const listeners: Record<string, () => void> = {};
    const removed: string[] = [];
    const exits: number[] = [];
    const logs: string[] = [];
    const remove = attachSignalHandlers(async () => 'drained', {
      logger: { info: (message) => logs.push(message) },
      exit: (code) => exits.push(code),
      processObj: {
        on: (event, listener) => {
          listeners[event] = listener as () => void;
          return undefined as never;
        },
        removeListener: (event) => {
          removed.push(event);
          return undefined as never;
        },
      },
    });
    listeners['SIGTERM']?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(exits).toEqual([0]);
    listeners['SIGINT']?.();
    expect(exits).toEqual([0, 1]);
    expect(logs.join('\n')).toContain('draining in-flight requests');
    expect(logs.join('\n')).toContain('shutdown complete: drained');
    remove();
    expect(removed).toEqual(['SIGTERM', 'SIGINT']);
  });

  it('exits 1 when draining fails', async () => {
    const listeners: Record<string, () => void> = {};
    const exits: number[] = [];
    const logs: string[] = [];
    attachSignalHandlers(
      async () => {
        throw new Error('boom');
      },
      {
        logger: { info: (message) => logs.push(message) },
        exit: (code) => exits.push(code),
        processObj: {
          on: (event, listener) => {
            listeners[event] = listener as () => void;
            return undefined as never;
          },
          removeListener: () => undefined as never,
        },
      },
    );
    listeners['SIGTERM']?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(exits).toEqual([1]);
    expect(logs.join('\n')).toContain('shutdown failed with error');
  });
});
