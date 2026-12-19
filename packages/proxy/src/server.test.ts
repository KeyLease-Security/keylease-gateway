import { request as httpRequest } from 'node:http';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Keypair } from '@stellar/stellar-sdk';
import { mintSessionToken } from '@keylease/cli/token';
import type { LeaseState } from '@keylease/cli/soroban';
import { describe, expect, it, vi } from 'vitest';
import {
  buildProxyServer,
  buildUpstreamHeaders,
  copyResponseHeaders,
  DEFAULT_RESPONSE_HEADER_TIMEOUT_MS,
  resolveUpstreamUrl,
  drainProxyServer,
  applyNoCacheToErrorReply,
  validateTraceparent,
  generateTraceparent,
} from './server.js';
import { LeaseVerifier, type LeaseStateProvider } from './verifier.js';
import { resolveConfig, describeConfig, attachSignalHandlers, ProxyConfigError } from './index.js';

const consumer = Keypair.random();
const NOW = Math.floor(Date.now() / 1000);

function leaseState(overrides: Partial<LeaseState> = {}): LeaseState {
  return {
    leaseId: 'lease-1',
    service: 'weather-api',
    provider: 'GCCJ6YI4KDNQJWVXQY2QZ6XKQ2J6QJ6YI4KDNQJWVXQY2QZ6XKQ2J6Q',
    consumer: consumer.publicKey(),
    callsLimit: 10,
    callsUsed: 0,
    expiresAt: NOW + 3_600,
    active: true,
    settled: false,
    pricePaid: 10_000,
    ...overrides,
  };
}

function mintToken(leaseId = 'lease-1', signer = consumer): string {
  return mintSessionToken({
    leaseId,
    consumerSecret: signer.secret(),
    issuedAt: NOW,
    expiresAt: NOW + 3_600,
  });
}

function makeVerifier(provider: LeaseStateProvider, cacheTtlMs = 30_000): LeaseVerifier {
  return new LeaseVerifier({ provider, cacheTtlMs });
}

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

function stubFetch(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): { impl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const impl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  };
  return { impl, calls };
}

function okJson(body: unknown, init: ResponseInit = {}): Response {
  const json = JSON.stringify(body);
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  if (!headers.has('content-length')) {
    headers.set('content-length', String(Buffer.byteLength(json)));
  }
  return new Response(json, {
    status: 200,
    ...init,
    headers,
  });
}

describe('resolveUpstreamUrl', () => {
  it('joins the request path and query onto the upstream origin', () => {
    expect(resolveUpstreamUrl('https://api.example.com', '/v1/weather?city=paris')).toBe(
      'https://api.example.com/v1/weather?city=paris',
    );
  });

  it('preserves an upstream base path prefix', () => {
    expect(resolveUpstreamUrl('https://api.example.com/gateway/', '/v1/weather')).toBe(
      'https://api.example.com/gateway/v1/weather',
    );
  });

  it('handles a bare "/" request', () => {
    expect(resolveUpstreamUrl('https://api.example.com', '/')).toBe(
      'https://api.example.com/',
    );
  });
});

describe('buildUpstreamHeaders', () => {
  it('drops hop-by-hop headers, non-allowlisted headers, and the lease token by default', () => {
    const out = buildUpstreamHeaders({
      host: 'proxy.local',
      connection: 'keep-alive',
      'content-length': '12',
      authorization: 'Bearer kls1.a.b',
      'content-type': 'application/json',
      accept: 'text/html',
      'user-agent': 'test-agent',
      'x-custom-unallowed': 'drop',
      cookie: 'session=1',
    });

    expect(out).toEqual({
      'content-type': 'application/json',
      accept: 'text/html',
      'user-agent': 'test-agent',
    });
  });

  it('keeps the lease token when explicitly forwarded', () => {
    const out = buildUpstreamHeaders(
      { authorization: 'Bearer kls1.a.b' },
      { forwardAuthorization: true },
    );
    expect(out['authorization']).toBe('Bearer kls1.a.b');
  });

  it('preserves multi-value headers by folding them onto one field line', () => {
    const out = buildUpstreamHeaders(
      { 'x-multi': ['a', 'b'], cookie: ['a=1', 'b=2'] },
      { forwardHeaders: ['x-multi', 'cookie'] },
    );
    expect(out['x-multi']).toBe('a, b');
    expect(out['cookie']).toBe('a=1; b=2');
  });

  it('forwards conditional if-* headers by default', () => {
    const out = buildUpstreamHeaders({
      'if-none-match': '"xyz"',
      'if-modified-since': 'yesterday',
      'if-match': '"abc"',
    });
    expect(out).toEqual({
      'if-none-match': '"xyz"',
      'if-modified-since': 'yesterday',
      'if-match': '"abc"',
    });
  });

  it('forwards extension headers specified via forwardHeaders', () => {
    const out = buildUpstreamHeaders(
      {
        'x-trace-id': '123',
        'x-other': 'ignore',
        cookie: 'user=admin',
      },
      { forwardHeaders: ['X-Trace-Id', 'cookie'] },
    );
    expect(out).toEqual({
      'x-trace-id': '123',
      cookie: 'user=admin',
    });
  });

  it('drops inbound headers starting with x-keylease-', () => {
    const out = buildUpstreamHeaders({
      'x-keylease-calls-remaining': '999999',
      'X-KeyLease-Custom': 'spoofed',
      'x-keylease-lease-id': 'fake',
      'content-type': 'application/json',
    });
    expect(out).toEqual({ 'content-type': 'application/json' });
  });

  it('drops inbound headers starting with x-forwarded-', () => {
    const out = buildUpstreamHeaders({
      'x-forwarded-for': '1.2.3.4',
      'x-forwarded-host': 'evil.com',
      'x-forwarded-proto': 'http',
      'content-type': 'application/json',
    });
    expect(out).toEqual({ 'content-type': 'application/json' });
  });
});

describe('proxy routing', () => {
  it('rejects requests without an Authorization header', async () => {
    const { impl, calls } = stubFetch(() => okJson({ upstream: true }));
    const provider: LeaseStateProvider = { getLeaseState: vi.fn(async () => leaseState()) };
    const app = buildProxyServer({ upstream: 'https://api.example.com', verifier: makeVerifier(provider), fetchImpl: impl });

    const res = await app.inject({ method: 'GET', url: '/v1/weather' });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: 'missing_token' });
    expect(calls).toHaveLength(0);
    expect(provider.getLeaseState).not.toHaveBeenCalled();
    await app.close();
  });

  it('returns 401 invalid_authorization for malformed bearer schemes', async () => {
    const provider: LeaseStateProvider = { getLeaseState: vi.fn(async () => leaseState()) };
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier(provider),
      fetchImpl: stubFetch(() => okJson({ upstream: true })).impl,
    });

    for (const authorization of [
      'Basic dXNlcjpwYXNz',
      'Bearer',
      'Bearer token extra',
      'Bearer token, Bearer another',
    ]) {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/weather',
        headers: { authorization },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ error: 'invalid_authorization' });
    }

    expect(provider.getLeaseState).not.toHaveBeenCalled();
    await app.close();
  });

  it('rejects an invalid token without touching the chain', async () => {
    const { impl, calls } = stubFetch(() => okJson({ upstream: true }));
    const provider: LeaseStateProvider = { getLeaseState: vi.fn(async () => leaseState()) };
    const app = buildProxyServer({ upstream: 'https://api.example.com', verifier: makeVerifier(provider), fetchImpl: impl });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/weather',
      headers: { authorization: 'Bearer garbage' },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: 'invalid_token' });
    expect(calls).toHaveLength(0);
    await app.close();
  });

  it('strips client-supplied x-keylease-* headers and sets legitimate values', async () => {
    const { impl, calls } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/resource',
      headers: {
        authorization: `Bearer ${mintToken()}`,
        'x-keylease-calls-remaining': '999999',
        'x-keylease-custom': 'spoofed-value',
        'X-KeyLease-Evil': 'attacker',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    const forwardedHeaders = calls[0]?.init?.headers as Record<string, string>;
    expect(forwardedHeaders['x-keylease-calls-remaining']).toBe('9');
    expect(forwardedHeaders['x-keylease-lease-id']).toBe('lease-1');
    expect(forwardedHeaders['x-keylease-custom']).toBeUndefined();
    expect(forwardedHeaders['x-keylease-evil']).toBeUndefined();
    await app.close();
  });

  it('forwards upstream status text and JSON body for 404, 429 and 500 responses', async () => {
    const cases = [
      { status: 404, statusText: 'Nope Not Found', body: { error: 'missing', code: 404 } },
      { status: 429, statusText: 'Slow Down', body: { error: 'rate_limited', retry: true } },
      { status: 500, statusText: 'Upstream Boom', body: { error: 'internal', detail: 'boom' } },
    ] as const;

    for (const testCase of cases) {
      const { impl } = stubFetch(
        () =>
          new Response(JSON.stringify(testCase.body), {
            status: testCase.status,
            statusText: testCase.statusText,
            headers: { 'content-type': 'application/json' },
          }),
      );

      const app = buildProxyServer({
        upstream: 'https://api.example.com',
        verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
        fetchImpl: impl,
      });

      const response = await app.inject({
        method: 'GET',
        url: '/v1/weather',
        headers: { authorization: `Bearer ${mintToken()}` },
      });

      expect(response.statusCode).toBe(testCase.status);
      expect(response.statusMessage).toBe(testCase.statusText);
      expect(response.headers['x-keylease-lease-id']).toBe('lease-1');
      expect(response.headers['x-keylease-calls-remaining']).toBe('9');
      expect(JSON.parse(response.body)).toEqual(testCase.body);

      await app.close();
    }
  });

  it('forwards an allowed request and returns the upstream response', async () => {
    const { impl, calls } = stubFetch(() => okJson({ temperature: 21 }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      forwardHeaders: ['x-trace-id'],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/weather?city=paris',
      headers: {
        authorization: `Bearer ${mintToken()}`,
        'x-trace-id': 'abc',
        host: 'proxy.local',
        connection: 'keep-alive',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ temperature: 21 });
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['x-keylease-lease-id']).toBe('lease-1');
    expect(res.headers['x-keylease-calls-remaining']).toBe('9');

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.example.com/v1/weather?city=paris');
    const init = calls[0]?.init as RequestInit & { headers: Record<string, string> };
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('manual');
    expect(init.headers['x-trace-id']).toBe('abc');
    expect(init.headers['x-keylease-lease-id']).toBe('lease-1');
    expect(init.headers['host']).toBeUndefined();
    expect(init.headers['connection']).toBeUndefined();
    expect(init.headers['authorization']).toBeUndefined();
    expect(init.headers['x-forwarded-for']).toContain('127.0.0.1');
    expect(init.body).toBeUndefined();

    await app.close();
  });

  it('does not follow upstream redirects: forwards 302 and location header untouched with redirect: manual', async () => {
    const { impl, calls } = stubFetch(() => {
      return new Response(null, {
        status: 302,
        headers: {
          location: 'https://other.example.com/target',
          'content-type': 'text/plain',
        },
      });
    });
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/redirect-me',
      headers: {
        authorization: `Bearer ${mintToken()}`,
      },
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers['location']).toBe('https://other.example.com/target');
    expect(res.headers['x-keylease-lease-id']).toBe('lease-1');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.redirect).toBe('manual');
    await app.close();
  });

  it('forwards only allowlisted headers unless extended via forwardHeaders', async () => {
    let forwardedHeaders: Record<string, string> = {};
    const { impl } = stubFetch((_url, init) => {
      forwardedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return okJson({ ok: true });
    });
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      forwardHeaders: ['x-custom-allowed'],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/headers-test',
      headers: {
        authorization: `Bearer ${mintToken()}`,
        accept: 'application/json',
        'accept-encoding': 'gzip',
        'user-agent': 'agent/1.0',
        'if-none-match': '"etag123"',
        'x-custom-allowed': 'forward-me',
        'x-secret-internal': 'drop-me',
        cookie: 'unconfigured-cookie=drop',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(forwardedHeaders['accept']).toBe('application/json');
    expect(forwardedHeaders['accept-encoding']).toBe('gzip');
    expect(forwardedHeaders['user-agent']).toBe('agent/1.0');
    expect(forwardedHeaders['if-none-match']).toBe('"etag123"');
    expect(forwardedHeaders['x-custom-allowed']).toBe('forward-me');
    expect(forwardedHeaders['x-secret-internal']).toBeUndefined();
    expect(forwardedHeaders['cookie']).toBeUndefined();
    await app.close();
  });

  it('strips the lease token but forwards method, body and content type', async () => {
    const { impl, calls } = stubFetch(() =>
      okJson({ created: true }, { status: 201 }),
    );
    const app = buildProxyServer({
      upstream: 'https://api.example.com/base',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });

    const payload = JSON.stringify({ query: 'rain' });
    const res = await app.inject({
      method: 'POST',
      url: '/search',
      headers: {
        authorization: `Bearer ${mintToken()}`,
        'content-type': 'application/json',
      },
      payload,
    });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ created: true });

    const init = calls[0]?.init as RequestInit & { headers: Record<string, string> };
    expect(calls[0]?.url).toBe('https://api.example.com/base/search');
    expect(init.method).toBe('POST');
    expect(init.headers['content-type']).toBe('application/json');
    expect(init.headers['authorization']).toBeUndefined();
    expect(String(init.body)).toBe(payload);

    await app.close();
  });

  it('keeps the lease token when forwardAuthorization is enabled', async () => {
    const token = mintToken();
    const { impl, calls } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      forwardAuthorization: true,
    });

    await app.inject({ method: 'GET', url: '/', headers: { authorization: `Bearer ${token}` } });

    const init = calls[0]?.init as RequestInit & { headers: Record<string, string> };
    expect(init.headers['authorization']).toBe(`Bearer ${token}`);
    await app.close();
  });

  it('refuses requests once the lease quota is exhausted', async () => {
    const { impl, calls } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState({ callsLimit: 1 }) }),
      fetchImpl: impl,
    });

    const headers = { authorization: `Bearer ${mintToken()}` };
    const first = await app.inject({ method: 'GET', url: '/v1/data', headers });
    expect(first.statusCode).toBe(200);
    expect(first.headers['x-keylease-calls-remaining']).toBe('0');

    const second = await app.inject({ method: 'GET', url: '/v1/data', headers });
    expect(second.statusCode).toBe(403);
    expect(second.json()).toMatchObject({ error: 'quota_exhausted' });
    expect(calls).toHaveLength(1);

    await app.close();
  });

  it('answers 403 when the lease does not exist on chain', async () => {
    const { impl, calls } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({
        getLeaseState: async (leaseId: string) => {
          throw Object.assign(new Error(`lease ${leaseId} was not found on chain`), {
            name: 'LeaseNotFoundError',
          });
        },
      }),
      fetchImpl: impl,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'lease_not_found' });
    expect(calls).toHaveLength(0);
    await app.close();
  });

  it('answers 503 when Soroban RPC is unavailable', async () => {
    const { impl } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier(
        {
          getLeaseState: async () => {
            throw new Error('ECONNREFUSED');
          },
        },
        12_500,
      ),
      fetchImpl: impl,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });

    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('13');
    expect(res.json()).toMatchObject({ error: 'verification_unavailable' });
    await app.close();
  });

  it('maps upstream failures to 502 and timeouts to 504', async () => {
    const provider: LeaseStateProvider = { getLeaseState: async () => leaseState() };

    const failing = stubFetch(() => {
      throw new Error('ECONNREFUSED');
    });
    const down = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier(provider),
      fetchImpl: failing.impl,
    });
    const downRes = await down.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });
    expect(downRes.statusCode).toBe(502);
    expect(downRes.json()).toMatchObject({ error: 'bad_gateway' });
    await down.close();

    const timingOut = stubFetch(() => {
      throw Object.assign(new Error('operation timed out'), { name: 'TimeoutError' });
    });
    const slow = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier(provider),
      fetchImpl: timingOut.impl,
    });
    const slowRes = await slow.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });
    expect(slowRes.statusCode).toBe(504);
    expect(slowRes.json()).toMatchObject({ error: 'gateway_timeout' });
    await slow.close();
  });

  it('aborts the upstream request when the client disconnects without logging a proxy error', async () => {
    let markFetchStarted!: () => void;
    let markSignalAborted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    const signalAborted = new Promise<void>((resolve) => {
      markSignalAborted = resolve;
    });
    let upstreamSignal: AbortSignal | undefined;
    const { impl } = stubFetch((_url, init) => {
      upstreamSignal = init?.signal as AbortSignal | undefined;
      markFetchStarted();
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => {
          markSignalAborted();
          reject(upstreamSignal?.reason);
        };
        if (upstreamSignal?.aborted) {
          abort();
        } else {
          upstreamSignal?.addEventListener('abort', abort, { once: true });
        }
      });
    });
    const verifier = makeVerifier({ getLeaseState: async () => leaseState() });
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      fetchImpl: impl,
    });
    let proxyErrorLogged = false;
    app.addHook('onRequest', async (request) => {
      vi.spyOn(request.log, 'error').mockImplementation(() => {
        proxyErrorLogged = true;
      });
    });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = httpRequest(address, {
      method: 'GET',
      path: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });
    client.on('error', () => {});
    client.end();

    try {
      await fetchStarted;
      client.destroy();
      await signalAborted;

      expect(upstreamSignal?.aborted).toBe(true);
      expect(verifier.localCalls('lease-1')).toBe(1);
      expect(proxyErrorLogged).toBe(false);
    } finally {
      client.destroy();
      await app.close();
    }
  });

  it('cancels a streaming upstream body when the client disconnects', async () => {
    let markBodyCancelled!: () => void;
    const bodyCancelled = new Promise<void>((resolve) => {
      markBodyCancelled = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial response'));
      },
      cancel() {
        markBodyCancelled();
      },
    });
    const { impl } = stubFetch(() => new Response(body, { headers: { 'content-type': 'text/plain' } }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = httpRequest(address, {
      method: 'GET',
      path: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });
    client.on('error', () => {});
    client.on('response', (response) => {
      response.once('data', () => response.destroy());
    });
    client.end();

    try {
      await bodyCancelled;
      expect(await drainProxyServer(app, 1_000)).toBe('drained');
    } finally {
      client.destroy();
      await app.close();
    }
  });

  it('preserves repeated vary and link headers alongside multiple set-cookie headers', async () => {
    const headers = new Headers();
    headers.append('vary', 'Accept-Encoding');
    headers.append('vary', 'Accept-Language');
    headers.append('link', '<https://api.example.com/v1?page=2>; rel="next"');
    headers.append('link', '<https://api.example.com/v1?page=9>; rel="last"');
    headers.append('set-cookie', 'a=1; Path=/');
    headers.append('set-cookie', 'b=2; Path=/');
    const { impl } = stubFetch(async () => new Response('ok', { status: 200, headers }));

    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });

    expect(res.statusCode).toBe(200);
    expect(String(res.headers['vary'])).toContain('Accept-Encoding');
    expect(String(res.headers['vary'])).toContain('Accept-Language');
    expect(String(res.headers['link'])).toContain('page=2');
    expect(String(res.headers['link'])).toContain('page=9');
    const setCookie = res.headers['set-cookie'];
    const cookies = Array.isArray(setCookie) ? setCookie : [String(setCookie)];
    expect(cookies.join(' ')).toContain('a=1');
    expect(cookies.join(' ')).toContain('b=2');
    await app.close();
  });

  it('appends repeated header names instead of overwriting them', () => {
    const written: Record<string, string | string[]> = {};
    const fakeReply = {
      header(key: string, value: string) {
        if (key === 'set-cookie') {
          const previous = written[key];
          written[key] =
            previous === undefined
              ? [value]
              : (Array.isArray(previous) ? previous : [previous]).concat(value);
        } else {
          written[key] = value;
        }
        return fakeReply;
      },
    };
    const repeated = {
      *[Symbol.iterator]() {
        yield ['vary', 'Accept-Encoding'] as [string, string];
        yield ['vary', 'Accept-Language'] as [string, string];
        yield ['set-cookie', 'a=1'] as [string, string];
        yield ['set-cookie', 'b=2'] as [string, string];
      },
      getSetCookie: () => ['a=1', 'b=2'],
    } as unknown as Headers;

    copyResponseHeaders(fakeReply as never, repeated);

    expect(written['vary']).toBe('Accept-Encoding, Accept-Language');
    expect(written['set-cookie']).toEqual(['a=1', 'b=2']);
  });

  it('forwards multi-value Set-Cookie headers', async () => {
    const headers = new Headers();
    headers.append('set-cookie', 'a=1; Path=/');
    headers.append('set-cookie', 'b=2; Path=/');
    const { impl } = stubFetch(async () => new Response('ok', { status: 200, headers }));

    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });

    expect(res.statusCode).toBe(200);
    const setCookie = res.headers['set-cookie'];
    const cookies = Array.isArray(setCookie) ? setCookie : [String(setCookie)];
    expect(cookies.join(' ')).toContain('a=1');
    expect(cookies.join(' ')).toContain('b=2');
    await app.close();
  });

  it('preserves non-JSON upstream bodies and content types', async () => {
    const csv = 'city,temp\nparis,21\n';
    const { impl } = stubFetch(
      async () =>
        new Response(csv, { status: 200, headers: { 'content-type': 'text/csv' } }),
    );
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/export',
      headers: { authorization: `Bearer ${mintToken()}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv');
    expect(res.body).toBe(csv);
    await app.close();
  });

  it('strips content-encoding when fetch already decoded a gzip body', async () => {
    // Node's fetch decompresses gzip/br transparently but keeps the header, so
    // the proxy receives plain bytes alongside `content-encoding: gzip`.
    const payload = JSON.stringify({ temperature: 21, city: 'paris' });
    const decoded = gunzipSync(gzipSync(Buffer.from(payload))).toString('utf8');
    const { impl } = stubFetch(
      async () =>
        new Response(decoded, {
          status: 200,
          headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        }),
    );
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/weather',
      headers: { authorization: `Bearer ${mintToken()}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(decoded);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.headers['content-length']).toBeUndefined();
    expect(res.headers['content-type']).toContain('application/json');
    await app.close();
  });

  it('answers HEAD without a body even when the upstream sends one', async () => {
    const { impl, calls } = stubFetch(
      async () => new Response('ignored', { status: 200, headers: { 'content-type': 'text/plain' } }),
    );
    const verifier = makeVerifier({ getLeaseState: async () => leaseState() });
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      fetchImpl: impl,
    });

    const res = await app.inject({
      method: 'HEAD',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('');
    expect(res.headers['content-type']).toContain('text/plain');
    expect(calls).toHaveLength(1);
    // A HEAD response still consumes exactly one call.
    expect(res.headers['x-keylease-calls-remaining']).toBe('9');
    expect(verifier.localCalls('lease-1')).toBe(1);
    await app.close();
  });

  it('forwards a 204 without a body and keeps its headers', async () => {
    const { impl, calls } = stubFetch(
      async () =>
        new Response(null, { status: 204, headers: { 'x-upstream-note': 'no-content' } }),
    );
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });

    const res = await app.inject({
      method: 'DELETE',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(res.headers['x-upstream-note']).toBe('no-content');
    expect(calls).toHaveLength(1);
    await app.close();
  });

  it('forwards a 304 without a body and keeps its headers', async () => {
    const { impl, calls } = stubFetch(
      async () => new Response(null, { status: 304, headers: { etag: '"v1"' } }),
    );
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });

    expect(res.statusCode).toBe(304);
    expect(res.body).toBe('');
    expect(res.headers['etag']).toBe('"v1"');
    expect(calls).toHaveLength(1);
    await app.close();
  });

  describe('request body limits', () => {
    it('rejects a body one byte over the limit with 413 payload_too_large before verification', async () => {
      const maxBodyBytes = 100;
      const { impl } = stubFetch(async () => okJson({ ok: true }));
      const verifier = makeVerifier({ getLeaseState: async () => leaseState() });
      const verifySpy = vi.spyOn(verifier, 'verifyAuthorization');
      const app = buildProxyServer({
        upstream: 'https://api.example.com',
        verifier,
        fetchImpl: impl,
        maxBodyBytes,
      });

      const overLimitBody = Buffer.alloc(maxBodyBytes + 1, 'a');
      const res = await app.inject({
        method: 'POST',
        url: '/v1/upload',
        headers: {
          authorization: `Bearer ${mintToken()}`,
          'content-type': 'application/octet-stream',
        },
        payload: overLimitBody,
      });

      expect(res.statusCode).toBe(413);
      const json = res.json();
      expect(json.error).toBe('payload_too_large');
      expect(json.message).toBeDefined();
      expect(verifySpy).not.toHaveBeenCalled();
      await app.close();
    });

    it('forwards a body at the limit', async () => {
      const maxBodyBytes = 100;
      let forwardedBody: Buffer | undefined;
      const { impl } = stubFetch(async (_url, init) => {
        forwardedBody = init?.body as Buffer;
        return okJson({ ok: true });
      });
      const verifier = makeVerifier({ getLeaseState: async () => leaseState() });
      const verifySpy = vi.spyOn(verifier, 'verifyAuthorization');
      const app = buildProxyServer({
        upstream: 'https://api.example.com',
        verifier,
        fetchImpl: impl,
        maxBodyBytes,
      });

      const atLimitBody = Buffer.alloc(maxBodyBytes, 'b');
      const res = await app.inject({
        method: 'POST',
        url: '/v1/upload',
        headers: {
          authorization: `Bearer ${mintToken()}`,
          'content-type': 'application/octet-stream',
        },
        payload: atLimitBody,
      });

      expect(res.statusCode).toBe(200);
      expect(verifySpy).toHaveBeenCalled();
      expect(forwardedBody).toEqual(atLimitBody);
      await app.close();
    });
  });

  describe('health and readiness endpoints', () => {
    it('returns 200 on /healthz without authentication and never proxies upstream', async () => {
      const { impl, calls } = stubFetch(() => okJson({ upstream: true }));
      const app = buildProxyServer({
        upstream: 'https://api.example.com',
        verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
        fetchImpl: impl,
      });

      const res = await app.inject({ method: 'GET', url: '/healthz' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok' });
      expect(calls).toHaveLength(0);
      await app.close();
    });

    it('returns 200 on /readyz when verifier has a cached reachable state', async () => {
      const { impl, calls } = stubFetch(() => okJson({ upstream: true }));
      const verifier = makeVerifier({ getLeaseState: async () => leaseState() });
      await verifier.verifyAuthorization(`Bearer ${mintToken()}`);

      const app = buildProxyServer({
        upstream: 'https://api.example.com',
        verifier,
        fetchImpl: impl,
      });

      const res = await app.inject({ method: 'GET', url: '/readyz' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok' });
      expect(calls).toHaveLength(0);
      await app.close();
    });

    it('returns 503 verification_unavailable on /readyz when RPC is down / cold', async () => {
      const { impl, calls } = stubFetch(() => okJson({ upstream: true }));
      const verifier = makeVerifier(
        {
          getLeaseState: async () => {
            throw new Error('ECONNREFUSED');
          },
        },
        45_000,
      );

      const app = buildProxyServer({
        upstream: 'https://api.example.com',
        verifier,
        fetchImpl: impl,
      });

      const res = await app.inject({ method: 'GET', url: '/readyz' });
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('30');
      expect(res.json()).toMatchObject({ error: 'verification_unavailable' });
      expect(calls).toHaveLength(0);
      await app.close();
    });
  });

  describe('Prometheus metrics endpoint', () => {
    it('is not registered when metricsEnabled is false or unset', async () => {
      const app = buildProxyServer({
        upstream: 'https://api.example.com',
        verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      });

      const res = await app.inject({ method: 'GET', url: '/metrics' });
      expect(res.statusCode).toBe(401);
      await app.close();
    });

    it('exposes Prometheus metrics and increments allow/deny counters and latency', async () => {
      const { impl, calls } = stubFetch(() => okJson({ ok: true }));
      const app = buildProxyServer({
        upstream: 'https://api.example.com',
        verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
        fetchImpl: impl,
        metricsEnabled: true,
      });

      const initial = await app.inject({ method: 'GET', url: '/metrics' });
      expect(initial.statusCode).toBe(200);
      expect(initial.headers['content-type']).toContain('text/plain');
      expect(initial.body).not.toContain('keylease_requests_total{');
      expect(initial.body).toContain('keylease_requests_allowed_total 0');
      expect(calls).toHaveLength(0);

      await app.inject({
        method: 'GET',
        url: '/v1/data',
        headers: { authorization: `Bearer ${mintToken()}` },
      });

      await app.inject({
        method: 'GET',
        url: '/v1/data',
        headers: { authorization: 'Bearer bad-token' },
      });

      const updated = await app.inject({ method: 'GET', url: '/metrics' });
      expect(updated.statusCode).toBe(200);
      expect(updated.body).toContain('keylease_requests_total{service="default",outcome="allowed"} 1');
      expect(updated.body).toContain('keylease_requests_total{service="default",outcome="invalid_token"} 1');
      expect(updated.body).toContain('keylease_requests_allowed_total 1');
      expect(updated.body).toContain('keylease_requests_denied_total{error="invalid_token"} 1');
      expect(updated.body).toContain('keylease_upstream_latency_seconds_count 1');
      expect(updated.body).toContain('keylease_cache_hits_total');
      expect(updated.body).toContain('keylease_cache_misses_total');
      await app.close();
    });

    it('labels request totals by configured service and escapes label values', async () => {
      const { impl } = stubFetch(() => okJson({ ok: true }));
      const app = buildProxyServer({
        upstream: 'https://api.example.com',
        verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
        fetchImpl: impl,
        metricsEnabled: true,
        metricsServiceId: 'weather-"api"\\v1\nedge',
      });

      await app.inject({
        method: 'GET',
        url: '/v1/data',
        headers: { authorization: `Bearer ${mintToken()}` },
      });

      const metrics = await app.inject({ method: 'GET', url: '/metrics' });
      expect(metrics.statusCode).toBe(200);
      expect(metrics.body).toContain(
        'keylease_requests_total{service="weather-\\"api\\"\\\\v1\\nedge",outcome="allowed"} 1',
      );
      await app.close();
    });

    it('resolves KEYLEASE_METRICS_ENABLED in config', () => {
      expect(
        resolveConfig({ KEYLEASE_UPSTREAM_URL: 'https://api.example.com' }).metricsEnabled,
      ).toBe(false);
      expect(
        resolveConfig({
          KEYLEASE_UPSTREAM_URL: 'https://api.example.com',
          KEYLEASE_METRICS_ENABLED: 'true',
        }).metricsEnabled,
      ).toBe(true);
    });
  });

  describe('graceful shutdown and connection draining', () => {
    it('waits for in-flight requests before closing', async () => {
      let resolveUpstream;
      const upstreamPromise = new Promise((resolve) => {
        resolveUpstream = resolve;
      });

      let onFetchStarted;
      const fetchStartedPromise = new Promise((resolve) => {
        onFetchStarted = resolve;
      });

      const { impl } = stubFetch(() => {
        onFetchStarted();
        return upstreamPromise;
      });

      const app = buildProxyServer({
        upstream: 'https://api.example.com',
        verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
        fetchImpl: impl,
      });

      let requestFinished = false;
      const requestPromise = app
        .inject({
          method: 'GET',
          url: '/v1/data',
          headers: { authorization: `Bearer ${mintToken()}` },
        })
        .then((res) => {
          requestFinished = true;
          return res;
        });

      await fetchStartedPromise;
      const drainPromise = drainProxyServer(app, 5000);
      expect(requestFinished).toBe(false);

      resolveUpstream(okJson({ done: true }));
      const [res, outcome] = await Promise.all([requestPromise, drainPromise]);

      expect(res.statusCode).toBe(200);
      expect(requestFinished).toBe(true);
      expect(outcome).toBe('drained');
    });

    it('returns timed_out when in-flight requests exceed timeout', async () => {
      const neverResolves = new Promise(() => {});
      let onFetchStarted;
      const fetchStartedPromise = new Promise((resolve) => {
        onFetchStarted = resolve;
      });

      const { impl } = stubFetch(() => {
        onFetchStarted();
        return neverResolves;
      });

      const app = buildProxyServer({
        upstream: 'https://api.example.com',
        verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
        fetchImpl: impl,
      });

      void app.inject({
        method: 'GET',
        url: '/v1/data',
        headers: { authorization: `Bearer ${mintToken()}` },
      });

      await fetchStartedPromise;
      const outcome = await drainProxyServer(app, 50);
      expect(outcome).toBe('timed_out');
      await app.close();
    });

    it('handles SIGTERM and forces exit on second signal', async () => {
      const listeners = {};
      const fakeProcess = {
        on: (sig, fn) => {
          listeners[sig] = fn;
          return fakeProcess;
        },
        removeListener: (sig) => {
          delete listeners[sig];
          return fakeProcess;
        },
      };

      const exitCalls = [];
      const logs = [];
      let drainCalled = false;

      const detach = attachSignalHandlers(
        async () => {
          drainCalled = true;
          return 'drained';
        },
        {
          processObj: fakeProcess,
          exit: (code) => exitCalls.push(code),
          logger: { info: (msg) => logs.push(msg) },
        },
      );

      expect(listeners['SIGTERM']).toBeDefined();

      listeners['SIGTERM']();
      expect(logs).toContain('received SIGTERM; draining in-flight requests...');
      expect(drainCalled).toBe(true);

      listeners['SIGTERM']();
      expect(logs.some((l) => l.includes('second SIGTERM'))).toBe(true);
      expect(exitCalls).toContain(1);

      detach();
      expect(listeners['SIGTERM']).toBeUndefined();
    });

    it('parses KEYLEASE_SHUTDOWN_TIMEOUT_MS in config', () => {
      expect(
        resolveConfig({ KEYLEASE_UPSTREAM_URL: 'https://api.example.com' }).shutdownTimeoutMs,
      ).toBe(10_000);
      expect(
        resolveConfig({
          KEYLEASE_UPSTREAM_URL: 'https://api.example.com',
          KEYLEASE_SHUTDOWN_TIMEOUT_MS: '5000',
        }).shutdownTimeoutMs,
      ).toBe(5_000);
    });
  });
});

describe('resolveConfig KEYLEASE_UPSTREAM_TIMEOUT_MS', () => {
  const baseEnv = { KEYLEASE_UPSTREAM_URL: 'https://api.example.com' };

  it('defaults to 15000 ms', () => {
    expect(resolveConfig(baseEnv).requestTimeoutMs).toBe(15_000);
  });

  it('parses a positive timeout', () => {
    expect(
      resolveConfig({ ...baseEnv, KEYLEASE_UPSTREAM_TIMEOUT_MS: '2500' }).requestTimeoutMs,
    ).toBe(2_500);
  });

  it('accepts 0 to disable the timeout', () => {
    expect(
      resolveConfig({ ...baseEnv, KEYLEASE_UPSTREAM_TIMEOUT_MS: '0' }).requestTimeoutMs,
    ).toBe(0);
  });

  it('rejects negative, fractional or non-numeric values', () => {
    for (const bad of ['-1', '1.5', 'abc', '']) {
      expect(() =>
        resolveConfig({ ...baseEnv, KEYLEASE_UPSTREAM_TIMEOUT_MS: bad }),
      ).toThrow(ProxyConfigError);
    }
  });

  it('reports the timeout in the startup summary', () => {
    const config = resolveConfig({ ...baseEnv, KEYLEASE_UPSTREAM_TIMEOUT_MS: '900' });
    expect(describeConfig(config)).toMatchObject({ requestTimeoutMs: 900 });
  });

  it('maps an upstream abort to 504 using the configured timeout', async () => {
    const { impl } = stubFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const abort = () =>
            reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }));
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        }),
    );
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      requestTimeoutMs: 10,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });

    expect(res.statusCode).toBe(504);
    expect(res.json()).toMatchObject({ error: 'gateway_timeout' });
    await app.close();
  });
});

describe('KEYLEASE_RESPONSE_HEADER_TIMEOUT_MS', () => {
  const baseEnv = { KEYLEASE_UPSTREAM_URL: 'https://api.example.com' };

  it('defaults to 15000 ms and accepts non-negative integer values', () => {
    expect(resolveConfig(baseEnv).responseHeaderTimeoutMs).toBe(
      DEFAULT_RESPONSE_HEADER_TIMEOUT_MS,
    );
    expect(describeConfig(resolveConfig(baseEnv))).toMatchObject({
      responseHeaderTimeoutMs: DEFAULT_RESPONSE_HEADER_TIMEOUT_MS,
    });
    expect(
      resolveConfig({ ...baseEnv, KEYLEASE_RESPONSE_HEADER_TIMEOUT_MS: '2500' })
        .responseHeaderTimeoutMs,
    ).toBe(2_500);
    expect(
      resolveConfig({ ...baseEnv, KEYLEASE_RESPONSE_HEADER_TIMEOUT_MS: '0' })
        .responseHeaderTimeoutMs,
    ).toBe(0);
  });

  it('rejects negative, fractional or non-numeric values', () => {
    for (const bad of ['-1', '1.5', 'abc', '']) {
      expect(() =>
        resolveConfig({ ...baseEnv, KEYLEASE_RESPONSE_HEADER_TIMEOUT_MS: bad }),
      ).toThrow(ProxyConfigError);
    }
  });

  it('returns 504 when upstream response headers exceed their deadline', async () => {
    const { impl } = stubFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const abort = () => reject(signal?.reason);
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        }),
    );
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      requestTimeoutMs: 250,
      responseHeaderTimeoutMs: 10,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });

    expect(res.statusCode).toBe(504);
    expect(res.json()).toMatchObject({ error: 'gateway_timeout' });
    await app.close();
  });

  it('keeps the header deadline from interrupting a slower response body', async () => {
    const { impl } = stubFetch(
      (_url, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('slow body'));
              const signal = init?.signal;
              const closeTimer = setTimeout(() => {
                signal?.removeEventListener('abort', abort);
                controller.close();
              }, 40);
              const abort = () => {
                clearTimeout(closeTimer);
                controller.error(signal?.reason);
              };
              signal?.addEventListener('abort', abort, { once: true });
            },
          }),
          { headers: { 'content-type': 'text/plain' } },
        ),
    );
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      requestTimeoutMs: 250,
      responseHeaderTimeoutMs: 10,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('slow body');
    await app.close();
  });
});

describe('resolveConfig KEYLEASE_MAX_BODY_BYTES', () => {
  const baseEnv = { KEYLEASE_UPSTREAM_URL: 'https://api.example.com' };

  it('defaults to 32 MiB', () => {
    const config = resolveConfig(baseEnv);
    expect(config.maxBodyBytes).toBe(32 * 1024 * 1024);
  });

  it('parses valid positive integer', () => {
    const config = resolveConfig({ ...baseEnv, KEYLEASE_MAX_BODY_BYTES: '1048576' });
    expect(config.maxBodyBytes).toBe(1048576);
  });

  it('rejects invalid or non-positive values', () => {
    expect(() => resolveConfig({ ...baseEnv, KEYLEASE_MAX_BODY_BYTES: '0' })).toThrow(
      ProxyConfigError,
    );
    expect(() => resolveConfig({ ...baseEnv, KEYLEASE_MAX_BODY_BYTES: '-10' })).toThrow(
      ProxyConfigError,
    );
    expect(() => resolveConfig({ ...baseEnv, KEYLEASE_MAX_BODY_BYTES: 'abc' })).toThrow(
      ProxyConfigError,
    );
    expect(() => resolveConfig({ ...baseEnv, KEYLEASE_MAX_BODY_BYTES: '12.34' })).toThrow(
      ProxyConfigError,
    );
  });

  it('rejects values exceeding sane upper bound of 1 GiB', () => {
    expect(() =>
      resolveConfig({ ...baseEnv, KEYLEASE_MAX_BODY_BYTES: String(1024 * 1024 * 1024 + 1) }),
    ).toThrow(ProxyConfigError);
  });
});

describe('x-request-id propagation', () => {
  function setup() {
    const { impl, calls } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });
    return { app, calls };
  }
  const forwardedId = (calls: FetchCall[]) =>
    (calls[0]?.init as { headers: Record<string, string> }).headers['x-request-id'];

  it('reuses a valid inbound id, forwards it and echoes it', async () => {
    const { app, calls } = setup();
    const res = await app.inject({
      method: 'GET',
      url: '/',
      headers: { authorization: `Bearer ${mintToken()}`, 'x-request-id': 'req-123.abc' },
    });
    expect(res.headers['x-request-id']).toBe('req-123.abc');
    expect(forwardedId(calls)).toBe('req-123.abc');
    await app.close();
  });

  it('generates an id when none is supplied, including on denials', async () => {
    const { app, calls } = setup();
    const ok = await app.inject({
      method: 'GET',
      url: '/',
      headers: { authorization: `Bearer ${mintToken()}` },
    });
    expect(ok.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(forwardedId(calls)).toBe(ok.headers['x-request-id']);
    const denied = await app.inject({ method: 'GET', url: '/' });
    expect(denied.statusCode).toBe(401);
    expect(denied.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    await app.close();
  });

  it('replaces ids with unsafe characters or excessive length', async () => {
    const { app } = setup();
    for (const bad of ['bad id<script>', 'a'.repeat(129), 'tab\tid']) {
      const res = await app.inject({
        method: 'GET',
        url: '/',
        headers: { authorization: `Bearer ${mintToken()}`, 'x-request-id': bad },
      });
      expect(res.headers['x-request-id']).not.toBe(bad);
      expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    }
    await app.close();
  });
});

describe('WebSocket upgrade requests', () => {
  it('answers 426 before verification and consumes no quota', async () => {
    const getLeaseState = vi.fn(async () => leaseState());
    const { impl, calls } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState }),
      fetchImpl: impl,
    });
    const res = await app.inject({
      method: 'GET',
      url: '/socket',
      headers: {
        authorization: `Bearer ${mintToken()}`,
        connection: 'keep-alive, Upgrade',
        upgrade: 'websocket',
      },
    });
    expect(res.statusCode).toBe(426);
    expect(res.headers['upgrade']).toBe('HTTP/1.1');
    expect(res.json()).toMatchObject({ error: 'upgrade_required' });
    expect(getLeaseState).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);

    const next = await app.inject({
      method: 'GET',
      url: '/',
      headers: { authorization: `Bearer ${mintToken()}` },
    });
    expect(next.headers['x-keylease-calls-remaining']).toBe('9');
    await app.close();
  });
});

describe('trustProxy and x-forwarded-* headers', () => {
  async function forwarded(trustProxy: boolean | string[], remoteAddress: string) {
    const { impl, calls } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      trustProxy,
    });
    await app.inject({
      method: 'GET',
      url: '/',
      remoteAddress,
      headers: {
        authorization: `Bearer ${mintToken()}`,
        host: 'proxy.local',
        'x-forwarded-for': '6.6.6.6',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'evil.example',
      },
    });
    await app.close();
    return (calls[0]?.init as { headers: Record<string, string> }).headers;
  }

  it('drops spoofed x-forwarded-* headers when trust is off (default)', async () => {
    const headers = await forwarded(false, '192.0.2.10');
    expect(headers['x-forwarded-for']).toBe('192.0.2.10');
    expect(headers['x-forwarded-proto']).toBe('http');
    expect(headers['x-forwarded-host']).toBe('proxy.local');
  });

  it('derives x-forwarded-* from a trusted edge proxy', async () => {
    const headers = await forwarded(true, '10.0.0.1');
    expect(headers['x-forwarded-for']).toBe('6.6.6.6, 10.0.0.1');
    expect(headers['x-forwarded-proto']).toBe('https');
    expect(headers['x-forwarded-host']).toBe('evil.example');
  });

  it('ignores forwarded headers from a peer outside the trusted CIDR list', async () => {
    const untrusted = await forwarded(['10.0.0.0/8'], '192.0.2.10');
    expect(untrusted['x-forwarded-for']).toBe('192.0.2.10');
    expect(untrusted['x-forwarded-proto']).toBe('http');
    const trusted = await forwarded(['10.0.0.0/8'], '10.1.2.3');
    expect(trusted['x-forwarded-for']).toBe('6.6.6.6, 10.1.2.3');
  });
});

describe('resolveConfig KEYLEASE_TRUST_PROXY', () => {
  const base = { KEYLEASE_UPSTREAM_URL: 'https://api.example.com' };
  it('parses false, true, hop counts and CIDR lists', () => {
    expect(resolveConfig(base).trustProxy).toBe(false);
    expect(resolveConfig({ ...base, KEYLEASE_TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    expect(resolveConfig({ ...base, KEYLEASE_TRUST_PROXY: '2' }).trustProxy).toBe(2);
    expect(
      resolveConfig({ ...base, KEYLEASE_TRUST_PROXY: '10.0.0.0/8, 127.0.0.1' }).trustProxy,
    ).toEqual(['10.0.0.0/8', '127.0.0.1']);
  });
  it('rejects garbage', () => {
    expect(() => resolveConfig({ ...base, KEYLEASE_TRUST_PROXY: 'yes please' })).toThrow(
      ProxyConfigError,
    );
  });
});

describe('in-flight upstream cap', () => {
  const baseEnv = { KEYLEASE_UPSTREAM_URL: 'https://api.example.com' };

  function gated(maxInFlight: number, fail = false) {
    const releases: Array<() => void> = [];
    const { impl, calls } = stubFetch(
      () =>
        new Promise<Response>((resolve, reject) => {
          releases.push(() => (fail ? reject(new Error('boom')) : resolve(okJson({ ok: true }))));
        }),
    );
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState({ callsLimit: 100 }) }),
      fetchImpl: impl,
      maxInFlight,
    });
    const send = () =>
      app.inject({
        method: 'GET',
        url: '/x',
        headers: { authorization: `Bearer ${mintToken()}` },
      });
    return { app, calls, releases, send };
  }

  it('sheds excess requests with 503 + Retry-After and charges no quota', async () => {
    const { app, calls, releases, send } = gated(1);
    const first = send();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const shed = await send();
    expect(shed.statusCode).toBe(503);
    expect(shed.headers['retry-after']).toBe('1');
    expect(shed.json()).toMatchObject({ error: 'overloaded' });
    expect(calls).toHaveLength(1);
    releases[0]!();
    expect((await first).statusCode).toBe(200);
    await app.close();
  });

  it('releases the slot after success and after upstream errors', async () => {
    const ok = gated(1);
    const p1 = ok.send();
    await vi.waitFor(() => expect(ok.calls).toHaveLength(1));
    ok.releases[0]!();
    await p1;
    const p2 = ok.send();
    await vi.waitFor(() => expect(ok.calls).toHaveLength(2));
    ok.releases[1]!();
    expect((await p2).statusCode).toBe(200);
    await ok.app.close();

    const bad = gated(1, true);
    const e1 = bad.send();
    await vi.waitFor(() => expect(bad.calls).toHaveLength(1));
    bad.releases[0]!();
    expect((await e1).statusCode).toBe(502);
    const e2 = bad.send();
    await vi.waitFor(() => expect(bad.calls).toHaveLength(2));
    bad.releases[1]!();
    expect((await e2).statusCode).toBe(502);
    await bad.app.close();
  });

  it('releases the slot on denials and 0 disables the cap', async () => {
    const { app, calls } = gated(1);
    for (let i = 0; i < 3; i += 1) {
      const denied = await app.inject({ method: 'GET', url: '/x' });
      expect(denied.statusCode).toBe(401);
    }
    expect(calls).toHaveLength(0);
    await app.close();

    const open = gated(0);
    const pending = [open.send(), open.send(), open.send()];
    await vi.waitFor(() => expect(open.calls).toHaveLength(3));
    open.releases.forEach((release) => release());
    for (const r of await Promise.all(pending)) expect(r.statusCode).toBe(200);
    await open.app.close();
  });

  it('parses KEYLEASE_MAX_INFLIGHT', () => {
    expect(resolveConfig(baseEnv).maxInFlight).toBe(1024);
    expect(resolveConfig({ ...baseEnv, KEYLEASE_MAX_INFLIGHT: '0' }).maxInFlight).toBe(0);
    expect(resolveConfig({ ...baseEnv, KEYLEASE_MAX_INFLIGHT: '8' }).maxInFlight).toBe(8);
    for (const bad of ['-1', 'abc', '1.5']) {
      expect(() => resolveConfig({ ...baseEnv, KEYLEASE_MAX_INFLIGHT: bad })).toThrow(
        ProxyConfigError,
      );
    }
  });

  it('parses KEYLEASE_FORWARD_HEADERS', () => {
    expect(resolveConfig(baseEnv).forwardHeaders).toEqual([]);
    expect(
      resolveConfig({
        ...baseEnv,
        KEYLEASE_FORWARD_HEADERS: ' X-Trace-Id, Cookie, x-custom-header ,, ',
      }).forwardHeaders,
    ).toEqual(['x-trace-id', 'cookie', 'x-custom-header']);
  });
});

describe('access log sizes', () => {
  it('logs request and response byte sizes without the path query', async () => {
    const { impl } = stubFetch(() => okJson({ hello: 'world' }));
    const lines: Array<Record<string, unknown>> = [];
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });
    app.log.info = ((obj: unknown, msg?: string) => {
      if (msg === 'access') lines.push(obj as Record<string, unknown>);
    }) as typeof app.log.info;
    const res = await app.inject({
      method: 'POST',
      url: '/echo?token=secret',
      headers: { authorization: `Bearer ${mintToken()}`, 'content-type': 'text/plain' },
      payload: 'abcde',
    });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toMatchObject({
      method: 'POST',
      path: '/echo',
      statusCode: 200,
      requestBytes: 5,
      responseBytes: Buffer.byteLength(res.body),
    });
    expect(lines[0]?.['responseBytes']).toBeGreaterThan(0);
    expect(JSON.stringify(lines[0])).not.toContain('secret');
    await app.close();
  });
});

describe('describeConfig', () => {
  it('never exposes secrets or upstream credentials', () => {
    const config = resolveConfig({
      KEYLEASE_UPSTREAM_URL: 'https://user:pa55word@api.example.com/v1?api_key=hunter2#frag',
      KEYLEASE_GATEWAY_SECRET: 'SABCDEFSECRETSEEDVALUE',
      KEYLEASE_TRUST_PROXY: '10.0.0.0/8',
    });
    const summary = describeConfig(config);
    const text = JSON.stringify(summary);
    for (const leaked of ['pa55word', 'hunter2', 'SABCDEF', 'user:', 'frag']) {
      expect(text).not.toContain(leaked);
    }
    expect(summary).toMatchObject({
      upstream: 'https://api.example.com/v1',
      onChainQuotaCommits: true,
      trustProxy: ['10.0.0.0/8'],
      maxInFlight: 1024,
    });
    expect(Object.keys(summary)).not.toContain('gatewaySecret');
  });
});

describe('buildUpstreamHeaders property test (request-smuggling vectors)', () => {
  // Dependency-free: a seeded mulberry32 PRNG keeps every run reproducible.
  function prng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const pick = <T>(rand: () => number, items: readonly T[]): T =>
    items[Math.floor(rand() * items.length)]!;
  const mixCase = (rand: () => number, name: string): string =>
    [...name].map((c) => (rand() < 0.5 ? c.toUpperCase() : c.toLowerCase())).join('');

  const FORBIDDEN = [
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'host',
    'content-length',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-forwarded-port',
    'x-keylease-lease-id',
    'x-keylease-calls-remaining',
    'authorization',
  ];
  const VALUES = [
    'chunked',
    'chunked, identity',
    '0',
    '5',
    '-1',
    'close',
    'keep-alive, Upgrade',
    'websocket',
    '1.2.3.4',
    'evil.example.com',
    'Bearer stolen',
    'x',
  ];
  const ALLOWED = [
    'accept',
    'content-type',
    'user-agent',
    'range',
    'if-match',
    'accept-language',
    'accept-encoding',
  ];

  it('never forwards hop-by-hop, forwarding or lease headers in any casing', () => {
    const rand = prng(0x5eed);
    for (let run = 0; run < 500; run += 1) {
      const input: Record<string, string | string[]> = {};
      const count = 1 + Math.floor(rand() * 12);
      for (let i = 0; i < count; i += 1) {
        const name = mixCase(rand, rand() < 0.6 ? pick(rand, FORBIDDEN) : pick(rand, ALLOWED));
        const value = pick(rand, VALUES);
        input[name] = rand() < 0.2 ? [value, pick(rand, VALUES)] : value;
      }
      const out = buildUpstreamHeaders(input);
      for (const key of Object.keys(out)) {
        expect(key, `run ${run}: ${JSON.stringify(input)}`).toBe(key.toLowerCase());
        expect(FORBIDDEN, `run ${run}: ${JSON.stringify(input)}`).not.toContain(key);
        expect(key.startsWith('x-keylease-')).toBe(false);
        expect(key.startsWith('x-forwarded-')).toBe(false);
      }
    }
  });

  it('keeps authorization only when forwarding is enabled and preserves allowlisted headers', () => {
    const rand = prng(0xc0ffee);
    for (let run = 0; run < 200; run += 1) {
      const name = mixCase(rand, pick(rand, ALLOWED));
      const value = pick(rand, VALUES);
      const input = { [name]: value, [mixCase(rand, 'Authorization')]: 'Bearer t' };
      expect(buildUpstreamHeaders(input)[name.toLowerCase()]).toBe(value);
      expect(buildUpstreamHeaders(input).authorization).toBeUndefined();
      expect(buildUpstreamHeaders(input, { forwardAuthorization: true }).authorization).toBe(
        'Bearer t',
      );
    }
  });

  it('filters through allowedHeaders when configured', () => {
    const out = buildUpstreamHeaders(
      {
        accept: 'text/html',
        'x-custom': 'allowed',
        'x-other': 'denied',
        authorization: 'Bearer kls1.a.b',
      },
      { allowedHeaders: ['accept', 'x-custom'] },
    );
    expect(out).toEqual({
      accept: 'text/html',
      'x-custom': 'allowed',
    });
  });

  it('is deterministic for a given seed', () => {
    const a = prng(42);
    const b = prng(42);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
});

describe('upstream circuit breaker', () => {
  it('opens circuit at failure threshold and fails fast with 503 without consuming quota', async () => {
    let now = NOW * 1000;
    const clock = () => now;

    let shouldFail = true;
    const { impl, calls } = stubFetch(() => {
      if (shouldFail) {
        throw new Error('ECONNREFUSED');
      }
      return okJson({ ok: true });
    });

    const getLeaseState = vi.fn(async () => leaseState({ callsLimit: 10 }));
    const verifier = new LeaseVerifier({ provider: { getLeaseState }, clock });

    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      fetchImpl: impl,
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownMs: 10_000,
      clock,
    });

    const token = mintToken();

    // Request 1: upstream failure 1
    const res1 = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res1.statusCode).toBe(502);
    expect(verifier.localCalls('lease-1')).toBe(1);

    // Request 2: upstream failure 2 -> reaches threshold, circuit opens!
    const res2 = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res2.statusCode).toBe(502);
    expect(verifier.localCalls('lease-1')).toBe(2);

    // Request 3: circuit is OPEN. Must fail fast with 503 upstream_unavailable
    // and must NOT consume quota!
    const res3 = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res3.statusCode).toBe(503);
    expect(res3.headers['retry-after']).toBeDefined();
    expect(res3.json()).toMatchObject({ error: 'upstream_unavailable' });
    // Local calls unchanged at 2! Quota untouched!
    expect(verifier.localCalls('lease-1')).toBe(2);
    // Fetch was NOT called for request 3!
    expect(calls).toHaveLength(2);

    // Advance clock past cooldown (10s) -> circuit becomes half-open
    now += 15_000;
    shouldFail = false; // upstream recovered

    // Request 4: half-open probe succeeds and closes the circuit
    const res4 = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res4.statusCode).toBe(200);
    expect(calls).toHaveLength(3);
    expect(verifier.localCalls('lease-1')).toBe(3);

    // Request 5: circuit is closed, works normally
    const res5 = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res5.statusCode).toBe(200);
    expect(calls).toHaveLength(4);
    expect(verifier.localCalls('lease-1')).toBe(4);

    await app.close();
  });

  it('half-open probe failure re-opens circuit', async () => {
    let now = NOW * 1000;
    const clock = () => now;

    const { impl } = stubFetch(() => {
      throw new Error('ECONNREFUSED');
    });

    const verifier = new LeaseVerifier({
      provider: { getLeaseState: async () => leaseState({ callsLimit: 10 }) },
      clock,
    });
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      fetchImpl: impl,
      circuitBreakerThreshold: 1,
      circuitBreakerCooldownMs: 5_000,
      clock,
    });

    const token = mintToken();

    // Request 1: fails and immediately opens circuit (threshold = 1)
    const res1 = await app.inject({
      method: 'GET',
      url: '/v1/test',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res1.statusCode).toBe(502);

    // Request 2: open -> 503
    const res2 = await app.inject({
      method: 'GET',
      url: '/v1/test',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res2.statusCode).toBe(503);

    // Advance clock into half-open
    now += 6_000;

    // Request 3: probe fails -> re-opens
    const res3 = await app.inject({
      method: 'GET',
      url: '/v1/test',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res3.statusCode).toBe(502);

    // Request 4: circuit is open again
    const res4 = await app.inject({
      method: 'GET',
      url: '/v1/test',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res4.statusCode).toBe(503);

    await app.close();
  });
});

describe('rate limit integration (429 Retry-After)', () => {
  it('returns 429 with Retry-After header and leaves quota untouched', async () => {
    const now = NOW * 1000;
    const clock = () => now;
    const { impl } = stubFetch(() => okJson({ ok: true }));

    const verifier = new LeaseVerifier({
      provider: { getLeaseState: async () => leaseState({ callsLimit: 10 }) },
      rateLimitPerMinute: 1,
      clock,
    });

    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      fetchImpl: impl,
      clock,
    });

    const token = mintToken();

    // 1st request: allowed
    const res1 = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res1.statusCode).toBe(200);
    expect(verifier.localCalls('lease-1')).toBe(1);

    // 2nd request: 429 rate limited
    const res2 = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res2.statusCode).toBe(429);
    expect(res2.headers['retry-after']).toBeDefined();
    expect(Number(res2.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(res2.json()).toMatchObject({ error: 'rate_limited' });
    // Quota remains 1
    expect(verifier.localCalls('lease-1')).toBe(1);

    await app.close();
  });
});

describe('resolveConfig for rate limit, service id, and circuit breaker', () => {
  const baseEnv = { KEYLEASE_UPSTREAM_URL: 'https://api.example.com' };

  it('parses valid KEYLEASE_RATE_LIMIT_PER_MINUTE', () => {
    expect(resolveConfig(baseEnv).rateLimitPerMinute).toBe(0);
    expect(resolveConfig({ ...baseEnv, KEYLEASE_RATE_LIMIT_PER_MINUTE: '0' }).rateLimitPerMinute).toBe(0);
    expect(resolveConfig({ ...baseEnv, KEYLEASE_RATE_LIMIT_PER_MINUTE: '60' }).rateLimitPerMinute).toBe(60);
    expect(() => resolveConfig({ ...baseEnv, KEYLEASE_RATE_LIMIT_PER_MINUTE: '-5' })).toThrow(ProxyConfigError);
    expect(() => resolveConfig({ ...baseEnv, KEYLEASE_RATE_LIMIT_PER_MINUTE: 'invalid' })).toThrow(ProxyConfigError);
  });

  it('parses KEYLEASE_SERVICE_ID', () => {
    expect(resolveConfig(baseEnv).serviceId).toBeUndefined();
    expect(resolveConfig({ ...baseEnv, KEYLEASE_SERVICE_ID: ' weather-api ' }).serviceId).toBe('weather-api');
    expect(resolveConfig({ ...baseEnv, KEYLEASE_SERVICE_ID: '' }).serviceId).toBeUndefined();
  });

  it('parses KEYLEASE_CIRCUIT_BREAKER_THRESHOLD and KEYLEASE_CIRCUIT_BREAKER_COOLDOWN_MS', () => {
    expect(resolveConfig(baseEnv).circuitBreakerThreshold).toBe(5);
    expect(resolveConfig(baseEnv).circuitBreakerCooldownMs).toBe(30_000);
    expect(resolveConfig({ ...baseEnv, KEYLEASE_CIRCUIT_BREAKER_THRESHOLD: '10' }).circuitBreakerThreshold).toBe(10);
    expect(resolveConfig({ ...baseEnv, KEYLEASE_CIRCUIT_BREAKER_THRESHOLD: '0' }).circuitBreakerThreshold).toBe(0);
    expect(() => resolveConfig({ ...baseEnv, KEYLEASE_CIRCUIT_BREAKER_THRESHOLD: '-1' })).toThrow(ProxyConfigError);

    expect(resolveConfig({ ...baseEnv, KEYLEASE_CIRCUIT_BREAKER_COOLDOWN_MS: '5000' }).circuitBreakerCooldownMs).toBe(5000);
    expect(() => resolveConfig({ ...baseEnv, KEYLEASE_CIRCUIT_BREAKER_COOLDOWN_MS: '0' })).toThrow(ProxyConfigError);
    expect(() => resolveConfig({ ...baseEnv, KEYLEASE_CIRCUIT_BREAKER_COOLDOWN_MS: '-10' })).toThrow(ProxyConfigError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Issue #213: x-request-id sanitisation
// ─────────────────────────────────────────────────────────────────────────────
describe('x-request-id sanitisation (#213)', () => {
  function setup() {
    const { impl, calls } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });
    return { app, calls };
  }

  it('accepts ids matching [A-Za-z0-9._:-] up to 128 chars', async () => {
    const { app } = setup();
    const safe = 'req-abc.123:XYZ-ok';
    const res = await app.inject({
      method: 'GET', url: '/',
      headers: { authorization: `Bearer ${mintToken()}`, 'x-request-id': safe },
    });
    expect(res.headers['x-request-id']).toBe(safe);
    await app.close();
  });

  it('replaces ids containing CRLF or control characters with a UUID', async () => {
    const { app } = setup();
    for (const bad of ['req\r\ninjected', 'req\x00null', 'req\ttab']) {
      const res = await app.inject({
        method: 'GET', url: '/',
        headers: { authorization: `Bearer ${mintToken()}`, 'x-request-id': bad },
      });
      expect(res.headers['x-request-id']).not.toBe(bad);
      expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    }
    await app.close();
  });

  it('replaces ids longer than 128 characters', async () => {
    const { app } = setup();
    const long = 'a'.repeat(129);
    const res = await app.inject({
      method: 'GET', url: '/',
      headers: { authorization: `Bearer ${mintToken()}`, 'x-request-id': long },
    });
    expect(res.headers['x-request-id']).not.toBe(long);
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    await app.close();
  });

  it('applies the same value to both the upstream forwarded header and the response', async () => {
    const { app, calls } = setup();
    const id = 'my-request:123';
    const res = await app.inject({
      method: 'GET', url: '/',
      headers: { authorization: `Bearer ${mintToken()}`, 'x-request-id': id },
    });
    const forwarded = (calls[0]?.init as { headers: Record<string, string> }).headers['x-request-id'];
    expect(res.headers['x-request-id']).toBe(id);
    expect(forwarded).toBe(id);
    await app.close();
  });

  it('rejects ids with characters outside the allowed set (tilde, plus, slash)', async () => {
    const { app } = setup();
    for (const bad of ['req~id', 'req+id', 'req/id', 'req=id']) {
      const res = await app.inject({
        method: 'GET', url: '/',
        headers: { authorization: `Bearer ${mintToken()}`, 'x-request-id': bad },
      });
      expect(res.headers['x-request-id']).not.toBe(bad);
      expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    }
    await app.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Issue #212: Cache-Control: no-store on error responses
// ─────────────────────────────────────────────────────────────────────────────
describe('Cache-Control: no-store on error responses (#212)', () => {
  it('applyNoCacheToErrorReply sets the header when absent', () => {
    const headers: Record<string, string> = {};
    const fakeReply = {
      hasHeader: (k: string) => k in headers,
      header: (k: string, v: string) => { headers[k] = v; return fakeReply; },
    };
    applyNoCacheToErrorReply(fakeReply as never);
    expect(headers['cache-control']).toBe('no-store');
  });

  it('applyNoCacheToErrorReply does not overwrite an existing Cache-Control', () => {
    const headers: Record<string, string> = { 'cache-control': 'max-age=60' };
    const fakeReply = {
      hasHeader: (k: string) => k in headers,
      header: (k: string, v: string) => { headers[k] = v; return fakeReply; },
    };
    applyNoCacheToErrorReply(fakeReply as never);
    expect(headers['cache-control']).toBe('max-age=60');
  });

  it('sets Cache-Control: no-store on 401 (missing token)', async () => {
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
    });
    const res = await app.inject({ method: 'GET', url: '/data' });
    expect(res.statusCode).toBe(401);
    expect(res.headers['cache-control']).toBe('no-store');
    await app.close();
  });

  it('sets Cache-Control: no-store on 403 (quota exhausted)', async () => {
    const { impl } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState({ callsLimit: 1 }) }),
      fetchImpl: impl,
    });
    const headers = { authorization: `Bearer ${mintToken()}` };
    await app.inject({ method: 'GET', url: '/data', headers });
    const res = await app.inject({ method: 'GET', url: '/data', headers });
    expect(res.statusCode).toBe(403);
    expect(res.headers['cache-control']).toBe('no-store');
    await app.close();
  });

  it('sets Cache-Control: no-store on 503 (upstream circuit breaker open)', async () => {
    const { impl } = stubFetch(() => { throw new Error('down'); });
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState({ callsLimit: 100 }) }),
      fetchImpl: impl,
      circuitBreakerThreshold: 1,
    });
    const headers = { authorization: `Bearer ${mintToken()}` };
    await app.inject({ method: 'GET', url: '/data', headers });
    const res = await app.inject({ method: 'GET', url: '/data', headers });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: 'upstream_unavailable' });
    expect(res.headers['cache-control']).toBe('no-store');
    await app.close();
  });

  it('sets Cache-Control: no-store on 503 (overloaded)', async () => {
    let release!: () => void;
    const { impl } = stubFetch(() => new Promise<Response>(r => { release = () => r(okJson({ ok: true })); }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState({ callsLimit: 100 }) }),
      fetchImpl: impl,
      maxInFlight: 1,
    });
    const headers = { authorization: `Bearer ${mintToken()}` };
    const first = app.inject({ method: 'GET', url: '/data', headers });
    await vi.waitFor(() => expect(release).toBeDefined());
    const shed = await app.inject({ method: 'GET', url: '/data', headers });
    expect(shed.statusCode).toBe(503);
    expect(shed.json()).toMatchObject({ error: 'overloaded' });
    expect(shed.headers['cache-control']).toBe('no-store');
    release();
    await first;
    await app.close();
  });

  it('does not set Cache-Control: no-store on successful upstream responses', async () => {
    const { impl } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });
    const res = await app.inject({
      method: 'GET', url: '/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBeUndefined();
    await app.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Issue #210: W3C traceparent / tracestate forwarding
// ─────────────────────────────────────────────────────────────────────────────
describe('validateTraceparent (#210)', () => {
  it('accepts a valid traceparent', () => {
    const valid = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    expect(validateTraceparent(valid)).toBe(valid);
  });

  it('lowercases a valid traceparent with uppercase hex', () => {
    const upper = '00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01';
    expect(validateTraceparent(upper)).toBe(upper.toLowerCase());
  });

  it('rejects an all-zero trace-id', () => {
    expect(validateTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeUndefined();
  });

  it('rejects malformed strings', () => {
    for (const bad of [
      'not-a-traceparent',
      '00-short-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-tooshort-01',
      '',
      undefined,
    ]) {
      expect(validateTraceparent(bad as string)).toBeUndefined();
    }
  });
});

describe('generateTraceparent (#210)', () => {
  it('generates a valid W3C traceparent', () => {
    const tp = generateTraceparent();
    expect(validateTraceparent(tp)).toBe(tp);
  });

  it('generates unique values', () => {
    const a = generateTraceparent();
    const b = generateTraceparent();
    expect(a).not.toBe(b);
  });
});

describe('trace header forwarding (#210)', () => {
  it('forwards a valid inbound traceparent when forwardTraceHeaders is true', async () => {
    const { impl, calls } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      forwardTraceHeaders: true,
    });
    const tp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const ts = 'rojo=00f067aa0ba902b7';
    await app.inject({
      method: 'GET', url: '/data',
      headers: { authorization: `Bearer ${mintToken()}`, traceparent: tp, tracestate: ts },
    });
    const fwdHeaders = (calls[0]?.init as { headers: Record<string, string> }).headers;
    expect(fwdHeaders['traceparent']).toBe(tp);
    expect(fwdHeaders['tracestate']).toBe(ts);
    await app.close();
  });

  it('generates a fresh traceparent when none is supplied', async () => {
    const { impl, calls } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      forwardTraceHeaders: true,
    });
    await app.inject({
      method: 'GET', url: '/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });
    const fwdHeaders = (calls[0]?.init as { headers: Record<string, string> }).headers;
    expect(fwdHeaders['traceparent']).toBeDefined();
    expect(validateTraceparent(fwdHeaders['traceparent'])).toBeTruthy();
    await app.close();
  });

  it('replaces an invalid inbound traceparent with a fresh one', async () => {
    const { impl, calls } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      forwardTraceHeaders: true,
    });
    await app.inject({
      method: 'GET', url: '/data',
      headers: { authorization: `Bearer ${mintToken()}`, traceparent: 'invalid-garbage' },
    });
    const fwdHeaders = (calls[0]?.init as { headers: Record<string, string> }).headers;
    expect(fwdHeaders['traceparent']).not.toBe('invalid-garbage');
    expect(validateTraceparent(fwdHeaders['traceparent'])).toBeTruthy();
    await app.close();
  });

  it('does not forward trace headers when forwardTraceHeaders is false (default)', async () => {
    const { impl, calls } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });
    const tp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    await app.inject({
      method: 'GET', url: '/data',
      headers: { authorization: `Bearer ${mintToken()}`, traceparent: tp },
    });
    const fwdHeaders = (calls[0]?.init as { headers: Record<string, string> }).headers;
    expect(fwdHeaders['traceparent']).toBeUndefined();
    await app.close();
  });

  it('resolves KEYLEASE_FORWARD_TRACE_HEADERS in config', () => {
    const base = { KEYLEASE_UPSTREAM_URL: 'https://api.example.com' };
    expect(resolveConfig(base).forwardTraceHeaders).toBe(false);
    expect(resolveConfig({ ...base, KEYLEASE_FORWARD_TRACE_HEADERS: 'true' }).forwardTraceHeaders).toBe(true);
    expect(resolveConfig({ ...base, KEYLEASE_FORWARD_TRACE_HEADERS: 'false' }).forwardTraceHeaders).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Issue #215: quota batch/flush counters in /metrics
// ─────────────────────────────────────────────────────────────────────────────
describe('quota metrics in /metrics (#215)', () => {
  it('renders quota counters and gauges when a quotaSink is provided', async () => {
    const { impl } = stubFetch(() => okJson({ ok: true }));
    const { OnChainQuota } = await import('./quota.js');
    const committer = { useCalls: vi.fn(async () => ({})) };
    const quotaSink = new OnChainQuota({ committer, batchSize: 100, flushIntervalMs: 0 });

    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      metricsEnabled: true,
      quotaSink,
    });

    // Trigger some quota activity
    quotaSink.record('lease-1');
    quotaSink.record('lease-1');
    await quotaSink.flush();
    quotaSink.record('lease-2');

    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('keylease_quota_flush_successes_total');
    expect(res.body).toContain('keylease_quota_flush_failures_total');
    expect(res.body).toContain('keylease_quota_pending_calls');
    expect(res.body).toContain('keylease_quota_pending_leases');
    // After flush, 2 successful commits; 1 pending call in new batch
    expect(res.body).toContain('keylease_quota_flush_successes_total 1');
    expect(res.body).toContain('keylease_quota_flush_failures_total 0');
    expect(res.body).toContain('keylease_quota_pending_calls 1');
    expect(res.body).toContain('keylease_quota_pending_leases 1');

    await quotaSink.close();
    await app.close();
  });

  it('omits quota metrics when no quotaSink is configured', async () => {
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      metricsEnabled: true,
    });
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('keylease_quota_flush_successes_total');
    await app.close();
  });
});

describe('problem+json error bodies', () => {
  it('returns application/problem+json when enabled', async () => {
    const { impl } = stubFetch(() => okJson({ upstream: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      problemJson: true,
    });

    const res = await app.inject({ method: 'GET', url: '/v1/weather' });

    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.json();
    expect(body.type).toContain('missing_token');
    expect(body.title).toBe('Missing token');
    expect(body.status).toBe(401);
    expect(body.detail).toBeDefined();
    await app.close();
  });

  it('keeps the legacy JSON shape by default', async () => {
    const { impl } = stubFetch(() => okJson({ upstream: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
    });

    const res = await app.inject({ method: 'GET', url: '/v1/weather' });

    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.json()).toMatchObject({ error: 'missing_token' });
    await app.close();
  });
});

describe('problem+json payload too large', () => {
  it('returns application/problem+json when enabled', async () => {
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      maxBodyBytes: 10,
      problemJson: true,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/upload',
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.alloc(11, 'a'),
    });

    expect(res.statusCode).toBe(413);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.json();
    expect(body.type).toContain('payload_too_large');
    expect(body.status).toBe(413);
    await app.close();
  });
});

describe('problem+json more errors', () => {
  it('bad gateway', async () => {
    const { impl } = stubFetch(() => { throw new Error('ECONNREFUSED'); });
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      problemJson: true,
    });
    const res = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });
    expect(res.statusCode).toBe(502);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json().type).toContain('bad_gateway');
    await app.close();
  });

  it('gateway timeout', async () => {
    const { impl } = stubFetch(() => { throw Object.assign(new Error('operation timed out'), { name: 'TimeoutError' }); });
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      problemJson: true,
    });
    const res = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}` },
    });
    expect(res.statusCode).toBe(504);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json().type).toContain('gateway_timeout');
    await app.close();
  });

  it('upgrade required', async () => {
    const { impl } = stubFetch(() => okJson({ ok: true }));
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier: makeVerifier({ getLeaseState: async () => leaseState() }),
      fetchImpl: impl,
      problemJson: true,
    });
    const res = await app.inject({
      method: 'GET',
      url: '/v1/data',
      headers: { authorization: `Bearer ${mintToken()}`, connection: 'upgrade', upgrade: 'websocket' },
    });
    expect(res.statusCode).toBe(426);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json().type).toContain('upgrade_required');
    await app.close();
  });
});
