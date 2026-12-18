import { Socket } from 'node:net';
import type { ConnectionError } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { buildProxyServer, isCorsPreflight, proxyClientErrorHandler } from './server.js';
import { LeaseVerifier } from './verifier.js';
import { resolveConfig } from './index.js';

function fixture(cors?: Parameters<typeof buildProxyServer>[0]['cors']) {
  const getLeaseState = vi.fn();
  const verifier = new LeaseVerifier({ provider: { getLeaseState } });
  const verify = vi.spyOn(verifier, 'verifyAuthorization');
  const fetchImpl = vi.fn();
  const app = buildProxyServer({ upstream: 'https://api.example.com', verifier, fetchImpl, cors });
  return { app, verify, fetchImpl, getLeaseState };
}
const preflight = {
  method: 'OPTIONS' as const,
  url: '/v1/weather',
  headers: { origin: 'https://app.example.com', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization,content-type' },
};

describe('browser CORS troubleshooting procedure', () => {
  it('allows an explicit origin without verifying a token, charging quota or calling upstream', async () => {
    const f = fixture({ allowedOrigins: ['https://app.example.com'], allowedHeaders: ['authorization', 'content-type'] });
    try {
      const res = await f.app.inject(preflight);
      expect(res.statusCode).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('https://app.example.com');
      expect(res.headers['access-control-allow-headers']).toContain('authorization');
      expect(res.headers['access-control-allow-methods']).toContain('GET');
      expect(res.headers['access-control-max-age']).toBe('600');
      expect(res.headers.vary).toContain('Origin');
      expect(f.verify).not.toHaveBeenCalled();
      expect(f.fetchImpl).not.toHaveBeenCalled();
      expect(f.getLeaseState).not.toHaveBeenCalled();
    } finally { await f.app.close(); }
  });
  it('returns no origin permission for a disallowed origin even though OPTIONS is 204', async () => {
    const f = fixture({ allowedOrigins: ['https://other.example.com'] });
    try {
      const res = await f.app.inject(preflight);
      expect(res.statusCode).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(f.verify).not.toHaveBeenCalled();
    } finally { await f.app.close(); }
  });
  it('handles wildcard origins and custom methods, headers, credentials and max-age', async () => {
    const wildcard = fixture();
    try { expect((await wildcard.app.inject(preflight)).headers['access-control-allow-origin']).toBe('*'); }
    finally { await wildcard.app.close(); }
    const f = fixture({ allowedOrigins: ['https://app.example.com'], allowedHeaders: ['Authorization'], allowedMethods: ['get'], allowCredentials: true, maxAgeSeconds: 10 });
    try {
      const res = await f.app.inject(preflight);
      expect(res.headers['access-control-allow-credentials']).toBe('true');
      expect(res.headers['access-control-max-age']).toBe('10');
      expect(res.headers['access-control-allow-methods']).toBe('GET');
      expect(res.headers['access-control-allow-headers']).toBe('authorization');
    } finally { await f.app.close(); }
    expect(() => fixture({ allowedOrigins: ['*'], allowCredentials: true })).toThrow(/wildcard/);
  });
  it('does not treat ordinary requests or empty requested methods as browser preflight', () => {
    expect(isCorsPreflight({ method: 'GET', headers: { 'access-control-request-method': 'GET' } })).toBe(false);
    expect(isCorsPreflight({ method: 'OPTIONS', headers: {} })).toBe(false);
    expect(isCorsPreflight({ method: 'OPTIONS', headers: { 'access-control-request-method': '  ' } })).toBe(false);
    expect(isCorsPreflight({ method: 'OPTIONS', headers: { 'access-control-request-method': 'GET' } })).toBe(false);
    expect(isCorsPreflight({ method: 'OPTIONS', headers: { origin: 'https://app.example.com', 'access-control-request-method': 'GET' } })).toBe(true);
  });
  it('validates CORS environment origins and headers rather than confusing them with upstream forwarding', () => {
    const env = { KEYLEASE_UPSTREAM_URL: 'https://api.example.com' };
    const config = resolveConfig({ ...env, KEYLEASE_CORS_ALLOWED_ORIGINS: 'https://app.example.com', KEYLEASE_CORS_ALLOWED_HEADERS: 'Authorization, Content-Type', KEYLEASE_CORS_ALLOW_CREDENTIALS: 'true', KEYLEASE_CORS_MAX_AGE_SECONDS: '12' });
    expect(config.cors.allowedOrigins).toEqual(['https://app.example.com']);
    expect(config.cors.allowedHeaders).toEqual(['authorization', 'content-type']);
    expect(config.forwardHeaders).toEqual([]);
    for (const origin of ['*,https://app.example.com', 'invalid', 'https://app.example.com/path']) {
      expect(() => resolveConfig({ ...env, KEYLEASE_CORS_ALLOWED_ORIGINS: origin })).toThrow();
    }
    for (const header of ['*,authorization', 'bad header']) {
      expect(() => resolveConfig({ ...env, KEYLEASE_CORS_ALLOWED_HEADERS: header })).toThrow();
    }
    expect(() => resolveConfig({ ...env, KEYLEASE_CORS_ALLOW_CREDENTIALS: 'true' })).toThrow(/explicit/);
  });
});

describe('incoming HTTP timeout and framing errors', () => {
  it.each([
    ['ERR_HTTP_REQUEST_TIMEOUT', 408, 'request_timeout'],
    ['HPE_HEADER_OVERFLOW', 431, 'Exceeded maximum'],
    ['HPE_INVALID_METHOD', 400, 'Client Error'],
  ])('renders %s without echoing raw request data', (code, status, message) => {
    const socket = new Socket();
    const write = vi.spyOn(socket, 'write').mockReturnValue(true);
    vi.spyOn(socket, 'destroy').mockReturnValue(socket);
    const error = Object.assign(new Error('sensitive raw input'), { code }) as ConnectionError;
    proxyClientErrorHandler(error, socket);
    const response = String(write.mock.calls[0]?.[0]);
    expect(response).toContain(`HTTP/1.1 ${status}`);
    expect(response).toContain(message);
    expect(response).not.toContain('sensitive raw input');
  });
  it('ignores a reset or an already destroyed socket', () => {
    const socket = new Socket();
    const write = vi.spyOn(socket, 'write');
    proxyClientErrorHandler(Object.assign(new Error('reset'), { code: 'ECONNRESET' }) as ConnectionError, socket);
    socket.destroy();
    proxyClientErrorHandler(Object.assign(new Error('bad'), { code: 'HPE_INVALID_METHOD' }) as ConnectionError, socket);
    expect(write).not.toHaveBeenCalled();
  });
});
