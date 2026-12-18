import { describe, expect, it, vi } from 'vitest';
import { buildProxyServer, isCorsPreflight, proxyClientErrorHandler } from './server.js';
import { LeaseVerifier } from './verifier.js';
import type { FastifyRequest } from 'fastify';

function makeVerifier(): { verifier: LeaseVerifier; getLeaseState: ReturnType<typeof vi.fn> } {
  const getLeaseState = vi.fn(async () => {
    throw new Error('preflight must not verify leases');
  });
  return { verifier: new LeaseVerifier({ provider: { getLeaseState } }), getLeaseState };
}

describe('isCorsPreflight', () => {
  it('accepts only OPTIONS with a requested method', () => {
    expect(
      isCorsPreflight({
        method: 'OPTIONS',
        headers: { 'access-control-request-method': 'POST' },
      } as unknown as Pick<FastifyRequest, 'method' | 'headers'>),
    ).toBe(true);
    expect(
      isCorsPreflight({
        method: 'GET',
        headers: { 'access-control-request-method': 'POST' },
      } as unknown as Pick<FastifyRequest, 'method' | 'headers'>),
    ).toBe(false);
    expect(
      isCorsPreflight({
        method: 'OPTIONS',
        headers: { 'access-control-request-method': '  ' },
      } as unknown as Pick<FastifyRequest, 'method' | 'headers'>),
    ).toBe(false);
  });
});

describe('CORS preflight', () => {
  it('answers preflight without verification or upstream calls', async () => {
    const { verifier, getLeaseState } = makeVerifier();
    const fetchImpl = vi.fn();
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const response = await app.inject({
      method: 'OPTIONS',
      url: '/v1/data',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      },
    });

    expect(response.statusCode).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe('*');
    expect(response.headers['access-control-allow-methods']).toContain('POST');
    expect(response.headers['access-control-allow-headers']).toBe(
      'authorization, content-type, x-request-id',
    );
    expect(response.headers['access-control-max-age']).toBe('600');
    expect(response.headers['x-request-id']).toBeTruthy();
    expect(getLeaseState).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('echoes requested headers when configured with wildcard headers', async () => {
    const { verifier } = makeVerifier();
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      cors: { allowedHeaders: ['*'] },
    });

    const withHeaders = await app.inject({
      method: 'OPTIONS',
      url: '/v1/data',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'X-One, X-Two',
      },
    });
    expect(withHeaders.headers['access-control-allow-headers']).toBe('x-one, x-two');

    const withoutHeaders = await app.inject({
      method: 'OPTIONS',
      url: '/v1/data',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'GET',
      },
    });
    expect(withoutHeaders.headers['access-control-allow-headers']).toBe('*');
  });

  it('supports explicit origins, credentials, custom headers, methods and max age', async () => {
    const { verifier } = makeVerifier();
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      cors: {
        allowedOrigins: ['https://app.example.com'],
        allowedHeaders: ['X-Custom'],
        allowedMethods: ['get', 'options'],
        allowCredentials: true,
        maxAgeSeconds: 120,
      },
    });

    const response = await app.inject({
      method: 'OPTIONS',
      url: '/v1/data',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'X-Custom',
      },
    });
    expect(response.statusCode).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(response.headers['access-control-allow-headers']).toBe('x-custom');
    expect(response.headers['access-control-allow-methods']).toBe('GET, OPTIONS');
    expect(response.headers['access-control-max-age']).toBe('120');
    expect(String(response.headers['vary'])).toContain('Origin');
  });

  it('rejects credentials combined with a wildcard origin', () => {
    const { verifier } = makeVerifier();
    expect(() =>
      buildProxyServer({
        upstream: 'https://api.example.com',
        verifier,
        cors: { allowCredentials: true },
      }),
    ).toThrow(/allowCredentials cannot be combined with a wildcard/);
  });
});

describe('CORS headers on responses', () => {
  it('adds CORS headers for allowed origins and omits them for other origins', async () => {
    const { verifier } = makeVerifier();
    const app = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      cors: { allowedOrigins: ['https://app.example.com'] },
    });

    const allowed = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { origin: 'https://app.example.com' },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(String(allowed.headers['vary'])).toContain('Origin');
    expect(allowed.headers['access-control-expose-headers']).toContain('x-keylease-lease-id');

    const denied = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(denied.statusCode).toBe(200);
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    await app.close();
  });

  it('uses wildcard origin without Vary and sends credentials when configured', async () => {
    const { verifier } = makeVerifier();
    const wildcard = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
    });
    const wildcardResponse = await wildcard.inject({
      method: 'GET',
      url: '/healthz',
      headers: { origin: 'https://any.example.com' },
    });
    expect(wildcardResponse.headers['access-control-allow-origin']).toBe('*');
    expect(wildcardResponse.headers['vary']).toBeUndefined();
    await wildcard.close();

    const credentialed = buildProxyServer({
      upstream: 'https://api.example.com',
      verifier,
      cors: {
        allowedOrigins: ['https://app.example.com'],
        allowCredentials: true,
      },
    });
    const credentialedResponse = await credentialed.inject({
      method: 'GET',
      url: '/healthz',
      headers: { origin: 'https://app.example.com' },
    });
    expect(credentialedResponse.headers['access-control-allow-credentials']).toBe('true');
    expect(credentialedResponse.headers['access-control-allow-origin']).toBe(
      'https://app.example.com',
    );
    await credentialed.close();
  });
});

describe('proxyClientErrorHandler', () => {
  function fakeSocket(writable = true) {
    return {
      writable,
      destroyed: false,
      write: vi.fn(),
      destroy: vi.fn(),
    };
  }

  it('ignores connection resets and destroyed sockets', () => {
    const reset = fakeSocket();
    proxyClientErrorHandler({ code: 'ECONNRESET' } as never, reset as never);
    expect(reset.write).not.toHaveBeenCalled();
    expect(reset.destroy).not.toHaveBeenCalled();

    const destroyed = fakeSocket();
    destroyed.destroyed = true;
    proxyClientErrorHandler({ code: 'OTHER' } as never, destroyed as never);
    expect(destroyed.write).not.toHaveBeenCalled();
  });

  it('answers request timeouts with a JSON 408', () => {
    const socket = fakeSocket();
    proxyClientErrorHandler({ code: 'ERR_HTTP_REQUEST_TIMEOUT' } as never, socket as never);
    expect(String(socket.write.mock.calls[0]?.[0])).toContain('408 Request Timeout');
    expect(String(socket.write.mock.calls[0]?.[0])).toContain('request_timeout');
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('answers header overflows with a JSON 431', () => {
    const socket = fakeSocket();
    proxyClientErrorHandler({ code: 'HPE_HEADER_OVERFLOW' } as never, socket as never);
    expect(String(socket.write.mock.calls[0]?.[0])).toContain('431 Request Header Fields Too Large');
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('answers other client errors with a JSON 400 without writing to dead sockets', () => {
    const socket = fakeSocket();
    proxyClientErrorHandler({ code: 'HPE_INVALID' } as never, socket as never);
    expect(String(socket.write.mock.calls[0]?.[0])).toContain('400 Bad Request');
    expect(socket.destroy).toHaveBeenCalled();

    const dead = fakeSocket(false);
    proxyClientErrorHandler({ code: 'HPE_INVALID' } as never, dead as never);
    expect(dead.write).not.toHaveBeenCalled();
    expect(dead.destroy).toHaveBeenCalled();
  });
});
