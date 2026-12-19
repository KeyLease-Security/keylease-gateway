/**
 * Edge reverse proxy: intercepts every request, verifies the KeyLease bearer
 * token (signature + cached on-chain state + local quota), then forwards
 * allowed requests to the protected upstream API.
 */
import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { LeaseVerifier } from './verifier.js';

/** Headers defined by RFC 9110 that must never be forwarded verbatim. */
export const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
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
]);

/** Response headers that are dropped instead of copied verbatim. */
export const DROPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set(['content-encoding']);

/** Browser CORS policy applied to preflight and forwarded responses. */
export interface CorsOptions {
  allowedOrigins?: string[];
  allowedHeaders?: string[];
  allowedMethods?: string[];
  allowCredentials?: boolean;
  maxAgeSeconds?: number;
}

export interface ResolvedCorsOptions {
  allowedOrigins: string[];
  allowedHeaders: string[];
  allowedMethods: string[];
  allowCredentials: boolean;
  maxAgeSeconds: number;
}

export const DEFAULT_CORS_ALLOWED_HEADERS: readonly string[] = [
  'authorization',
  'content-type',
  'x-request-id',
];
export const DEFAULT_CORS_ALLOWED_METHODS: readonly string[] = [
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
];
export const DEFAULT_CORS_MAX_AGE_SECONDS = 600;
export const CORS_EXPOSED_HEADERS: readonly string[] = [
  'x-request-id',
  'x-keylease-lease-id',
  'x-keylease-calls-remaining',
];

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  /** Consecutive failures before the circuit opens. Defaults to 5; 0 disables. */
  threshold?: number;
  /** Cooldown in milliseconds before probing half-open. Defaults to 30s. */
  cooldownMs?: number;
  /** Injected clock in milliseconds. Defaults to Date.now. */
  clock?: () => number;
}

export class CircuitBreaker {
  readonly threshold: number;
  readonly cooldownMs: number;
  private readonly clock: () => number;

  private state: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private openedAt = 0;
  private probeInFlight = false;

  constructor(options: CircuitBreakerOptions = {}) {
    this.threshold = options.threshold ?? 5;
    this.cooldownMs = options.cooldownMs ?? 30_000;
    this.clock = options.clock ?? Date.now;
  }

  get consecutiveFailureCount(): number {
    return this.consecutiveFailures;
  }

  currentState(): CircuitState {
    if (this.threshold <= 0) return 'closed';
    if (this.state === 'open') {
      const now = this.clock();
      if (now - this.openedAt >= this.cooldownMs) {
        this.state = 'half-open';
        this.probeInFlight = false;
        return 'half-open';
      }
    }
    return this.state;
  }

  canAttempt(): boolean {
    if (this.threshold <= 0) return true;
    const current = this.currentState();
    if (current === 'closed') return true;
    if (current === 'half-open') {
      if (!this.probeInFlight) {
        this.probeInFlight = true;
        return true;
      }
      return false;
    }
    return false;
  }

  getRetryAfterSeconds(): number {
    const now = this.clock();
    const remainingMs = Math.max(0, this.openedAt + this.cooldownMs - now);
    return Math.max(1, Math.ceil(remainingMs / 1000));
  }

  recordSuccess(): void {
    if (this.threshold <= 0) return;
    this.consecutiveFailures = 0;
    this.state = 'closed';
    this.probeInFlight = false;
  }

  recordFailure(): void {
    if (this.threshold <= 0) return;
    this.consecutiveFailures += 1;
    this.probeInFlight = false;
    if (this.state === 'half-open' || this.consecutiveFailures >= this.threshold) {
      this.state = 'open';
      this.openedAt = this.clock();
    }
  }

  reset(): void {
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.openedAt = 0;
    this.probeInFlight = false;
  }
}

export interface ProxyOptions {
  /** Base URL of the protected API, e.g. `https://api.example.com`. */
  upstream: string;
  verifier: LeaseVerifier;
  /** Injectable `fetch` for tests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Optional allowlist of headers to forward upstream. */
  allowedHeaders?: ReadonlySet<string> | string[];
  /** Browser cross-origin response policy. */
  cors?: CorsOptions;
  /** Fastify logger toggle. Defaults to `false`. */
  logger?: boolean;
  /** Forward the caller's lease token upstream. Defaults to `false`. */
  forwardAuthorization?: boolean;
  /** Additional request headers to forward upstream. */
  forwardHeaders?: Iterable<string> | undefined;
  /** Per-request upstream timeout in milliseconds. Defaults to 15s; 0 disables it. */
  requestTimeoutMs?: number;
  /** Fastify keep-alive timeout in milliseconds. */
  keepAliveTimeoutMs?: number;
  /** Fastify inbound request timeout in milliseconds. */
  incomingRequestTimeoutMs?: number;
  /** Deadline for upstream response headers in milliseconds. Defaults to 15s; 0 disables it. */
  responseHeaderTimeoutMs?: number;
  /** Expose Prometheus metrics on /metrics. Defaults to `false`. */
  metricsEnabled?: boolean;
  /**
   * Service id label for metrics. When omitted, verifier.serviceId or "default"
   * is used. Cardinality is fixed to this single configured value.
   */
  metricsServiceId?: string;
  /** Maximum request body size in bytes. Defaults to 32 MiB. */
  maxBodyBytes?: number;
  /**
   * Fastify `trustProxy` setting: `true`, a hop count, or CIDR/IP list of
   * trusted edge proxies. Defaults to `false`, in which case every inbound
   * `x-forwarded-*` header is dropped instead of forwarded.
   */
  trustProxy?: boolean | number | string | string[];
  /**
   * Maximum number of proxied requests handled at once (verification through
   * the end of the upstream response). Excess requests get a 503 with
   * `Retry-After`. Defaults to 1024; 0 disables the cap.
   */
  maxInFlight?: number;
  /** Consecutive failures before opening the upstream circuit breaker (default: 5, 0 disables). */
  circuitBreakerThreshold?: number;
  /** Cooldown in ms before circuit breaker transitions to half-open (default: 30000). */
  circuitBreakerCooldownMs?: number;
  /** Pre-built CircuitBreaker instance. */
  circuitBreaker?: CircuitBreaker;
  /** Injected clock for testing. */
  clock?: () => number;
  /**
   * When `true`, validate and forward W3C `traceparent` / `tracestate` headers
   * from the client, or generate a fresh traceparent when the client sent none.
   * Defaults to `false`.
   */
  forwardTraceHeaders?: boolean;
  /**
   * Optional quota sink. When provided and `metricsEnabled` is true, flush
   * counters and pending-call gauges are rendered in /metrics.
   */
  quotaSink?: { stats(): { flushSuccesses: number; flushFailures: number; pendingCalls: number; pendingLeases: number } } | undefined;
  /**
   * When `true`, proxy-generated errors use RFC 9457 `application/problem+json`
   * bodies with `type`, `title`, `status` and `detail`. Defaults to `false`,
   * which keeps the historical `{ error, message }` JSON shape.
   */
  problemJson?: boolean;
  /** Alias for `problemJson`. */
  problemJsonEnabled?: boolean;
  /** Alias for `problemJson`. */
  problemDetails?: boolean;
  /** Alias for `problemJson`. */
  rfc9457?: boolean;
}

export const DEFAULT_MAX_IN_FLIGHT = 1024;
/** Default per-request upstream timeout; `0` disables it. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
/** Default deadline for receiving upstream response headers. */
export const DEFAULT_RESPONSE_HEADER_TIMEOUT_MS = 15_000;

const REQUEST_ID_HEADER = 'x-request-id';
const VALID_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Applies `Cache-Control: no-store` to a denial or error reply so that shared
 * caches (CDNs, reverse proxies) never replay a per-token denial.  Only set
 * when no `Cache-Control` header has been placed already (upstream responses
 * arrive through `copyResponseHeaders` which must not be overridden).
 */
export function applyNoCacheToErrorReply(reply: FastifyReply): FastifyReply {
  if (!reply.hasHeader('cache-control')) {
    reply.header('cache-control', 'no-store');
  }
  return reply;
}

/**
 * W3C traceparent format: version-traceid-parentid-flags
 * https://www.w3.org/TR/trace-context/#traceparent-header-field-values
 */
const TRACEPARENT_RE =
  /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i;

/**
 * Returns `traceparent` unchanged if it matches the W3C format, otherwise
 * `undefined`.  An all-zero trace-id is invalid per the spec.
 */
export function validateTraceparent(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const lower = value.toLowerCase();
  if (!TRACEPARENT_RE.test(lower)) return undefined;
  // All-zero trace-id is explicitly invalid (§3.2.2.3)
  if (lower.slice(3, 35) === '0'.repeat(32)) return undefined;
  return lower;
}

/**
 * Generates a fresh W3C traceparent with a random 128-bit trace-id,
 * a zero parent-id and flags=01 (sampled).
 * A single UUID supplies the 32 hex-char trace-id (128 bits, dashes stripped).
 */
export function generateTraceparent(): string {
  const traceId = randomUUID().replace(/-/g, '');
  return `00-${traceId}-0000000000000000-01`;
}

/** Returns the inbound request id when it is safe to reuse, otherwise a fresh one. */
export function resolveRequestId(incoming: string | string[] | undefined): string {
  if (typeof incoming === 'string' && VALID_REQUEST_ID.test(incoming)) return incoming;
  return randomUUID();
}

export const METRICS_LATENCY_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** Escape a Prometheus label value per the text exposition format. */
export function escapePrometheusLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

export interface ForwardedRequestInit {
  method: string;
  headers: Record<string, string>;
  body?: Buffer | undefined;
  signal?: AbortSignal | undefined;
  redirect?: 'error' | 'follow' | 'manual' | undefined;
}

/** Normalises a relative request URL against the configured upstream. */
export function resolveUpstreamUrl(upstream: string, rawUrl: string): string {
  const base = new URL(upstream);
  const path = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
  const basePath = base.pathname === '/' ? '' : base.pathname.replace(/\/+$/, '');
  return new URL(`${basePath}${path}`, base.origin).toString();
}

/** Default allowlist of request headers forwarded upstream. */
export const DEFAULT_FORWARDED_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-charset',
  'accept-encoding',
  'accept-language',
  'content-type',
  'content-encoding',
  'content-language',
  'range',
  'user-agent',
]);

/** Returns whether an incoming header name is allowed to be forwarded upstream. */
export function isAllowedForwardHeader(
  name: string,
  extraHeaders?: ReadonlySet<string> | undefined,
): boolean {
  const lower = name.toLowerCase();
  if (DEFAULT_FORWARDED_HEADERS.has(lower)) return true;
  if (lower.startsWith('if-')) return true;
  if (extraHeaders?.has(lower)) return true;
  return false;
}

/**
 * Copies request headers, allowing only default allowlisted headers, conditional
 * `if-*` headers, and explicitly configured `forwardHeaders` (and auth when enabled).
 * Multi-valued headers are folded onto a single field line: `; ` for cookies
 * (RFC 6265), `, ` for everything else.
 */
export function buildUpstreamHeaders(
  headers: Record<string, string | string[] | undefined>,
  options: {
    allowedHeaders?: ReadonlySet<string> | string[];
    forwardAuthorization?: boolean;
    forwardHeaders?: Iterable<string> | undefined;
  } = {},
): Record<string, string> {
  const extraHeaders = options.forwardHeaders
    ? new Set(Array.from(options.forwardHeaders, (h) => h.toLowerCase().trim()).filter(Boolean))
    : undefined;
  const configuredHeaders = new Set([
    ...(extraHeaders ?? []),
    ...(options.allowedHeaders ?? []),
  ].map((header) => header.toLowerCase()));
  const out: Record<string, string> = {};
  const allowlist = options.allowedHeaders
    ? new Set(Array.from(options.allowedHeaders).map((h) => h.toLowerCase()))
    : undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (lower.startsWith('x-keylease-')) continue;
    // Forwarding metadata is rebuilt by the proxy from trusted values only.
    if (lower.startsWith('x-forwarded-')) continue;
    if (allowlist !== undefined && !allowlist.has(lower)) continue;
    if (lower === 'authorization') {
      if (options.forwardAuthorization === true) {
        out[lower] = Array.isArray(value) ? value.join(', ') : value;
      }
      continue;
    }
    if (
      isAllowedForwardHeader(lower, configuredHeaders) &&
      (allowlist === undefined || allowlist.has(lower))
    ) {
      out[lower] = Array.isArray(value) ? value.join(lower === 'cookie' ? '; ' : ', ') : value;
    }
  }
  return out;
}

function isUpgradeRequest(request: FastifyRequest): boolean {
  const connection = request.headers.connection;
  const upgrade = request.headers.upgrade;
  return (
    typeof upgrade === 'string' &&
    upgrade.length > 0 &&
    typeof connection === 'string' &&
    connection
      .split(',')
      .some((token) => token.trim().toLowerCase() === 'upgrade')
  );
}

function allowsBody(method: string): boolean {
  return method !== 'GET' && method !== 'HEAD';
}

/**
 * Copies upstream response headers minus hop-by-hop and encoding headers.
 *
 * `content-encoding` is dropped because the body handed to Fastify has already
 * been decoded by `fetch` (see {@link DROPPED_RESPONSE_HEADERS}); `content-length`
 * is dropped with the hop-by-hop set because the response body is streamed and
 * its decoded length is not known when headers are copied.
 */
export function copyResponseHeaders(reply: FastifyReply, headers: Headers): void {
  const setCookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  const accumulated = new Map<string, string[]>();
  for (const [key, value] of headers) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (DROPPED_RESPONSE_HEADERS.has(lower)) continue;
    if (lower === 'set-cookie') continue;
    if (value === undefined) continue;
    const values = accumulated.get(lower);
    if (values === undefined) {
      accumulated.set(lower, [value]);
    } else {
      values.push(value);
    }
  }
  for (const [key, values] of accumulated) {
    reply.header(key, values.length === 1 ? values[0]! : values.join(', '));
  }
  for (const cookie of setCookies) {
    reply.header('set-cookie', cookie);
  }
}

/** True for browser CORS preflight: `OPTIONS` plus `Access-Control-Request-Method`. */
export function isCorsPreflight(
  request: Pick<FastifyRequest, 'method' | 'headers'>,
): boolean {
  if (request.method !== 'OPTIONS') return false;
  const requestedMethod = request.headers['access-control-request-method'];
  return typeof requestedMethod === 'string' && requestedMethod.trim().length > 0;
}

function normalizeCors(cors: CorsOptions | undefined): ResolvedCorsOptions {
  const allowedOrigins = cors?.allowedOrigins?.length ? cors.allowedOrigins : ['*'];
  const allowCredentials = cors?.allowCredentials === true;
  if (allowCredentials && allowedOrigins.includes('*')) {
    throw new Error(
      'CORS allowCredentials cannot be combined with a wildcard origin; list explicit origins instead',
    );
  }
  return {
    allowedOrigins,
    allowedHeaders: cors?.allowedHeaders?.length
      ? cors.allowedHeaders.map((header) => header.toLowerCase())
      : [...DEFAULT_CORS_ALLOWED_HEADERS],
    allowedMethods: cors?.allowedMethods?.length
      ? cors.allowedMethods.map((method) => method.toUpperCase())
      : [...DEFAULT_CORS_ALLOWED_METHODS],
    allowCredentials,
    maxAgeSeconds: cors?.maxAgeSeconds ?? DEFAULT_CORS_MAX_AGE_SECONDS,
  };
}

/** Returns the `Access-Control-Allow-Origin` value for this origin, if any. */
function allowedCorsOrigin(
  origin: string | undefined,
  cors: ResolvedCorsOptions,
): string | undefined {
  if (origin === undefined || origin === '') return undefined;
  if (cors.allowedOrigins.includes('*') && !cors.allowCredentials) return '*';
  return cors.allowedOrigins.includes(origin) ? origin : undefined;
}

function appendVary(reply: FastifyReply, value: string): void {
  const current = reply.getHeader('vary');
  const values =
    current === undefined
      ? []
      : (Array.isArray(current) ? current : [current]).flatMap((entry) =>
          String(entry)
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0),
        );
  if (!values.some((entry) => entry.toLowerCase() === value.toLowerCase())) {
    values.push(value);
  }
  reply.header('vary', values.join(', '));
}

/** Applies the configured CORS response headers for a browser request. */
function applyCorsHeaders(
  request: FastifyRequest,
  reply: FastifyReply,
  cors: ResolvedCorsOptions,
): void {
  const origin = request.headers.origin;
  if (typeof origin !== 'string') return;
  const allowed = allowedCorsOrigin(origin, cors);
  if (allowed === undefined) return;
  reply.header('access-control-allow-origin', allowed);
  if (allowed !== '*') appendVary(reply, 'Origin');
  if (cors.allowCredentials) {
    reply.header('access-control-allow-credentials', 'true');
  }
  reply.header('access-control-expose-headers', CORS_EXPOSED_HEADERS.join(', '));
}

/** Answers a preflight without touching the verifier, quota or upstream. */
function answerPreflight(
  request: FastifyRequest,
  reply: FastifyReply,
  cors: ResolvedCorsOptions,
): FastifyReply {
  applyCorsHeaders(request, reply, cors);
  reply.header('access-control-allow-methods', cors.allowedMethods.join(', '));

  const requested = request.headers['access-control-request-headers'];
  const requestedHeaders =
    typeof requested === 'string'
      ? requested
          .split(',')
          .map((header) => header.trim().toLowerCase())
          .filter((header) => header.length > 0)
      : [];
  if (cors.allowedHeaders.includes('*') && !cors.allowCredentials) {
    reply.header(
      'access-control-allow-headers',
      requestedHeaders.length > 0 ? requestedHeaders.join(', ') : '*',
    );
  } else {
    reply.header('access-control-allow-headers', cors.allowedHeaders.join(', '));
  }
  reply.header('access-control-max-age', String(cors.maxAgeSeconds));
  reply.header(REQUEST_ID_HEADER, request.id);
  return reply.code(204).send();
}

function writeJsonClientError(
  socket: Socket,
  status: number,
  reason: string,
  body: Record<string, unknown>,
  contentType = 'application/json; charset=utf-8',
): void {
  if (!socket.writable) return;
  const payload = JSON.stringify(body);
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n` +
      `Content-Type: ${contentType}\r\nConnection: close\r\n\r\n${payload}`,
  );
}

/**
 * Fastify client-error handler. It mirrors Fastify's defaults but gives an
 * inbound request timeout a JSON `408 request_timeout` body instead of the
 * generic "Client Timeout" payload.
 */
export function proxyClientErrorHandler(
  error: NodeJS.ErrnoException,
  socket: Socket,
  problemJson = false,
): void {
  if (error.code === 'ECONNRESET' || socket.destroyed) return;
  if (error.code === 'ERR_HTTP_REQUEST_TIMEOUT') {
    writeJsonClientError(
      socket,
      408,
      'Request Timeout',
      proxyProblemBody(
        408,
        'request_timeout',
        'request did not complete within the configured timeout',
        problemJson,
      ),
      proxyProblemContentType(problemJson),
    );
    socket.destroy(error);
    return;
  }
  if (error.code === 'HPE_HEADER_OVERFLOW') {
    writeJsonClientError(
      socket,
      431,
      'Request Header Fields Too Large',
      problemJson
        ? proxyProblemBody(
            431,
            'Request Header Fields Too Large',
            'Exceeded maximum allowed HTTP header size',
            true,
          )
        : {
            error: 'Request Header Fields Too Large',
            message: 'Exceeded maximum allowed HTTP header size',
            statusCode: 431,
          },
      proxyProblemContentType(problemJson),
    );
    socket.destroy(error);
    return;
  }
  writeJsonClientError(
    socket,
    400,
    'Bad Request',
    problemJson
      ? proxyProblemBody(400, 'Bad Request', 'Client Error', true)
      : {
          error: 'Bad Request',
          message: 'Client Error',
          statusCode: 400,
        },
    proxyProblemContentType(problemJson),
  );
  socket.destroy(error);
}

/** Stable base URI used for RFC 9457 problem type URIs. */
export const PROBLEM_TYPE_BASE_URI = 'https://keylease.dev/problems';
export const PROBLEM_TYPE_BASE = PROBLEM_TYPE_BASE_URI;
export const PROBLEM_TYPE_BASE_URL = PROBLEM_TYPE_BASE_URI;
export const PROBLEM_BASE_URI = PROBLEM_TYPE_BASE_URI;

/** Converts a proxy error code into a stable, URI-safe slug. */
export function problemCodeSlug(code: string): string {
  return String(code)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'error';
}

/** Maps a proxy error code to its stable RFC 9457 problem type URI. */
export function problemTypeUri(code: string): string {
  return `${PROBLEM_TYPE_BASE_URI}/${problemCodeSlug(code)}`;
}
export const problemTypeFor = problemTypeUri;
export const problemType = problemTypeUri;
export const getProblemType = problemTypeUri;
export const problemTypeUriForCode = problemTypeUri;

/** Short human-readable titles for known proxy error codes. */
export const PROXY_PROBLEM_TITLES: Readonly<Record<string, string>> = {
  missing_token: 'Missing token',
  invalid_authorization: 'Invalid authorization',
  invalid_token: 'Invalid token',
  token_expired: 'Token expired',
  token_lifetime_exceeded: 'Token lifetime exceeded',
  token_lease_mismatch: 'Token lease mismatch',
  lease_not_found: 'Lease not found',
  verification_unavailable: 'Verification unavailable',
  lease_inactive: 'Lease inactive',
  lease_expired: 'Lease expired',
  consumer_mismatch: 'Consumer mismatch',
  quota_exhausted: 'Quota exhausted',
  lease_service_mismatch: 'Lease service mismatch',
  rate_limited: 'Rate limited',
  overloaded: 'Overloaded',
  upgrade_required: 'Upgrade required',
  upstream_unavailable: 'Upstream unavailable',
  payload_too_large: 'Payload too large',
  bad_gateway: 'Bad gateway',
  gateway_timeout: 'Gateway timeout',
  request_timeout: 'Request timeout',
  'Request Header Fields Too Large': 'Request header fields too large',
  'Bad Request': 'Bad request',
};

export const PROBLEM_TITLES = PROXY_PROBLEM_TITLES;

/** Builds the RFC 9457 / legacy body for a proxy error. */
export function proxyProblemBody(
  status: number,
  code: string,
  message: string,
  problemJson = false,
): Record<string, unknown> {
  if (!problemJson) {
    return { error: code, message };
  }
  return {
    type: problemTypeUri(code),
    title: PROXY_PROBLEM_TITLES[code] ?? String(code),
    status,
    detail: message,
  };
}
export const problemJsonBody = proxyProblemBody;
export const toProblemJson = proxyProblemBody;
export const problemBody = proxyProblemBody;

/** Content type for proxy error responses. */
export function proxyProblemContentType(problemJson = false): string {
  return problemJson ? 'application/problem+json; charset=utf-8' : 'application/json; charset=utf-8';
}
export const problemContentType = proxyProblemContentType;

/** Known proxy error codes mapped to stable problem type URIs. */
export const PROXY_PROBLEM_TYPES: Record<string, string> = {
  missing_token: problemTypeUri('missing_token'),
  invalid_authorization: problemTypeUri('invalid_authorization'),
  invalid_token: problemTypeUri('invalid_token'),
  token_expired: problemTypeUri('token_expired'),
  token_lifetime_exceeded: problemTypeUri('token_lifetime_exceeded'),
  token_lease_mismatch: problemTypeUri('token_lease_mismatch'),
  lease_not_found: problemTypeUri('lease_not_found'),
  verification_unavailable: problemTypeUri('verification_unavailable'),
  lease_inactive: problemTypeUri('lease_inactive'),
  lease_expired: problemTypeUri('lease_expired'),
  consumer_mismatch: problemTypeUri('consumer_mismatch'),
  quota_exhausted: problemTypeUri('quota_exhausted'),
  lease_service_mismatch: problemTypeUri('lease_service_mismatch'),
  rate_limited: problemTypeUri('rate_limited'),
  overloaded: problemTypeUri('overloaded'),
  upgrade_required: problemTypeUri('upgrade_required'),
  upstream_unavailable: problemTypeUri('upstream_unavailable'),
  payload_too_large: problemTypeUri('payload_too_large'),
  bad_gateway: problemTypeUri('bad_gateway'),
  gateway_timeout: problemTypeUri('gateway_timeout'),
  request_timeout: problemTypeUri('request_timeout'),
  'Request Header Fields Too Large': problemTypeUri('Request Header Fields Too Large'),
  'Bad Request': problemTypeUri('Bad Request'),
};
export const PROBLEM_TYPES = PROXY_PROBLEM_TYPES;
export const PROBLEM_TYPE_URIS = PROXY_PROBLEM_TYPES;
export const PROXY_PROBLEM_TYPE_URIS = PROXY_PROBLEM_TYPES;

/**
 * Builds the proxy server. The caller owns the lifecycle (`listen`/`close`),
 * which keeps this function fully testable through `fastify.inject`.
 */
export function buildProxyServer(options: ProxyOptions): FastifyInstance {
  const { verifier, upstream } = options;
  const fetchImpl: typeof fetch = options.fetchImpl ?? globalThis.fetch;
  const cors = normalizeCors(options.cors);
  const forwardHeaders = options.forwardHeaders;
  const forwardTraceHeaders = options.forwardTraceHeaders === true;
  const problemJson =
    options.problemJson === true ||
    options.problemJsonEnabled === true ||
    options.problemDetails === true ||
    options.rfc9457 === true;
  const circuitBreaker =
    options.circuitBreaker ??
    new CircuitBreaker({
      threshold: options.circuitBreakerThreshold,
      cooldownMs: options.circuitBreakerCooldownMs,
      clock: options.clock,
    });
  const forwardAuthorization = options.forwardAuthorization === true;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const verificationRetryAfterSeconds = Math.max(
    1,
    Math.ceil(Math.min(verifier.cacheTtlMs, 30_000) / 1_000),
  );

  // Parse every payload as a buffer so the proxy forwards bodies untouched.
  const maxBodyBytes = options.maxBodyBytes ?? 32 * 1024 * 1024;
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: maxBodyBytes,
    // Fastify accepts a hop count at runtime even though its typings omit `number`.
    trustProxy: (options.trustProxy ?? false) as boolean,
    requestIdHeader: false,
    genReqId: (req) => resolveRequestId(req.headers[REQUEST_ID_HEADER]),
    clientErrorHandler: (error, socket) => proxyClientErrorHandler(error, socket, problemJson),
    ...(options.keepAliveTimeoutMs === undefined
      ? {}
      : { keepAliveTimeout: options.keepAliveTimeoutMs }),
    ...(options.incomingRequestTimeoutMs === undefined
      ? {}
      : { requestTimeout: options.incomingRequestTimeoutMs }),
  });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });

  const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  const responseHeaderTimeoutMs =
    options.responseHeaderTimeoutMs ?? DEFAULT_RESPONSE_HEADER_TIMEOUT_MS;
  let upstreamSlots = 0;

  let inFlightRequests = 0;
  const drainWaiters = new Set<() => void>();
  const settleInFlight = new WeakMap<FastifyRequest, () => void>();

  /** Stores the resolved traceparent per request when forwardTraceHeaders is on. */
  const requestTraceparent = new WeakMap<FastifyRequest['raw'], string>();
  const responseByteCounts = new WeakMap<FastifyRequest['raw'], number>();

  app.addHook('onRequest', async (request, reply) => {
    inFlightRequests += 1;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      request.raw.socket.off('close', settle);
      reply.raw.off('close', settle);
      reply.raw.off('finish', settle);
      inFlightRequests -= 1;
      if (inFlightRequests <= 0) {
        for (const waiter of drainWaiters) {
          waiter();
        }
        drainWaiters.clear();
      }
    };
    settleInFlight.set(request, settle);
    request.raw.socket.once('close', settle);
    reply.raw.once('close', settle);
    reply.raw.once('finish', settle);
    // Strip client-supplied x-keylease-* headers before verification runs.
    for (const key of Object.keys(request.headers)) {
      if (key.toLowerCase().startsWith('x-keylease-')) {
        delete request.headers[key];
      }
    }
    reply.header(REQUEST_ID_HEADER, request.id);
  });

  app.addHook('onSend', async (request, reply, payload) => {
    // Browser responses (including denials) must carry the configured CORS
    // headers or the browser withholds the body from the caller.
    applyCorsHeaders(request, reply, cors);
    return payload;
  });

  app.addHook('onResponse', async (request, reply) => {
    const requestBytes = Number(request.headers['content-length'] ?? 0);
    const responseBytes = responseByteCounts.get(request.raw) ?? 0;
    request.log.info(
      {
        requestId: request.id,
        method: request.method,
        path: (request.raw.url ?? '/').split('?')[0],
        statusCode: reply.statusCode,
        requestBytes: Number.isFinite(requestBytes) ? requestBytes : 0,
        responseBytes: Number.isFinite(responseBytes) ? responseBytes : 0,
        durationMs: Math.round(reply.elapsedTime),
        ...(requestTraceparent.has(request.raw)
          ? { traceId: requestTraceparent.get(request.raw)!.split('-')[1] }
          : {}),
      },
      'access',
    );
    settleInFlight.get(request)?.();
  });

  (app as unknown as { drainInFlight: () => Promise<void> }).drainInFlight = async () => {
    if (inFlightRequests > 0) {
      await new Promise<void>((resolve) => drainWaiters.add(resolve));
    }
  };

  const metrics = {
    requestsTotal: 0,
    requestsAllowed: 0,
    requestsDenied: new Map<string, number>(),
    requestsByOutcome: new Map<string, number>(),
    latencyBuckets: new Array(METRICS_LATENCY_BUCKETS.length).fill(0),
    latencySum: 0,
    latencyCount: 0,
  };
  const metricsServiceId =
    options.metricsServiceId ?? verifier.serviceId ?? 'default';
  const metricsServiceLabel = escapePrometheusLabelValue(metricsServiceId);
  const recordOutcome = (outcome: string) => {
    metrics.requestsByOutcome.set(outcome, (metrics.requestsByOutcome.get(outcome) ?? 0) + 1);
  };

  const recordLatency = (seconds: number) => {
    metrics.latencyCount += 1;
    metrics.latencySum += seconds;
    for (let i = 0; i < METRICS_LATENCY_BUCKETS.length; i += 1) {
      if (seconds <= METRICS_LATENCY_BUCKETS[i]!) {
        metrics.latencyBuckets[i]! += 1;
      }
    }
  };

  app.setErrorHandler((error, _request, reply) => {
    const err =
      typeof error === 'object' && error !== null
        ? (error as { statusCode?: number; code?: string; message?: string })
        : null;
    if (err?.statusCode === 413 || err?.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      const message = err.message ?? 'request body exceeds the configured limit';
      return reply
        .code(413)
        .type(proxyProblemContentType(problemJson))
        .send(proxyProblemBody(413, 'payload_too_large', message, problemJson));
    }
    return reply.send(error);
  });
  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    metrics.requestsTotal += 1;
    // A preflight is unauthenticated by design: answer it before verification,
    // in-flight accounting and quota, so no lease call is ever consumed.
    if (isCorsPreflight(request)) {
      recordOutcome('preflight');
      return answerPreflight(request, reply, cors);
    }
    if (maxInFlight > 0 && upstreamSlots >= maxInFlight) {
      recordOutcome('overloaded');
      return reply
        .code(503)
        .header('cache-control', 'no-store')
        .header('retry-after', '1')
        .type(proxyProblemContentType(problemJson))
        .send(
          proxyProblemBody(
            503,
            'overloaded',
            'too many in-flight upstream requests; retry shortly',
            problemJson,
          ),
        );
    }
    // Taken before verification so shed requests are never charged against a lease.
    upstreamSlots += 1;
    try {
      return await handleProxied(request, reply);
    } finally {
      upstreamSlots -= 1;
    }
  };

  const handleProxied = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> => {
    if (isUpgradeRequest(request)) {
      // Upgrades are never proxied; refuse before the lease is verified or charged.
      recordOutcome('upgrade_required');
      return reply
        .code(426)
        .header('connection', 'Upgrade')
        .header('upgrade', 'HTTP/1.1')
        .type(proxyProblemContentType(problemJson))
        .send(
          proxyProblemBody(
            426,
            'upgrade_required',
            'protocol upgrades (e.g. WebSocket) are not supported by this proxy',
            problemJson,
          ),
        );
    }

    if (!circuitBreaker.canAttempt()) {
      metrics.requestsDenied.set(
        'upstream_unavailable',
        (metrics.requestsDenied.get('upstream_unavailable') ?? 0) + 1,
      );
      recordOutcome('upstream_unavailable');
      return reply
        .code(503)
        .header('cache-control', 'no-store')
        .header('retry-after', String(circuitBreaker.getRetryAfterSeconds()))
        .type(proxyProblemContentType(problemJson))
        .send(
          proxyProblemBody(
            503,
            'upstream_unavailable',
            'upstream circuit breaker is open',
            problemJson,
          ),
        );
    }

    const decision = await verifier.verifyAuthorization(request.headers.authorization);
    if (!decision.ok) {
      metrics.requestsDenied.set(
        decision.reason,
        (metrics.requestsDenied.get(decision.reason) ?? 0) + 1,
      );
      recordOutcome(decision.reason);
      request.log.info(
        { reason: decision.reason, url: request.url, requestId: request.id },
        'request denied by lease verifier',
      );
      const deniedReply = reply.code(decision.status).type(proxyProblemContentType(problemJson));
      applyNoCacheToErrorReply(deniedReply);
      if (decision.status === 503) {
        deniedReply.header('retry-after', String(verificationRetryAfterSeconds));
      } else if (decision.status === 429 && decision.retryAfter !== undefined) {
        deniedReply.header('retry-after', String(decision.retryAfter));
      }
      return deniedReply.send(
        proxyProblemBody(decision.status, decision.reason, decision.message, problemJson),
      );
    }

    metrics.requestsAllowed += 1;

    const target = resolveUpstreamUrl(upstream, request.raw.url ?? '/');
    const method = request.method;
    const headers = buildUpstreamHeaders(request.headers, {
      forwardAuthorization,
      forwardHeaders,
    });
    const payload =
      allowsBody(method) && Buffer.isBuffer(request.body) && request.body.length > 0
        ? request.body
        : undefined;
    const clientAbortController = new AbortController();
    const socket = request.raw.socket;
    let responseStream: Readable | undefined;
    let upstreamResponseStream: Readable | undefined;
    responseByteCounts.set(request.raw, 0);
    const abortOnDisconnect = () => {
      if (reply.raw.writableEnded) return;
      clientAbortController.abort();
      if (responseStream !== undefined && !responseStream.destroyed) {
        responseStream.destroy();
      }
      if (upstreamResponseStream !== undefined && !upstreamResponseStream.destroyed) {
        upstreamResponseStream.destroy();
      }
    };
    const cleanup = () => {
      socket.off('close', abortOnDisconnect);
      reply.raw.off('close', abortOnDisconnect);
      reply.raw.off('close', cleanup);
      reply.raw.off('finish', cleanup);
    };
    if (socket.destroyed) {
      abortOnDisconnect();
    } else {
      socket.once('close', abortOnDisconnect);
    }
    reply.raw.once('close', abortOnDisconnect);
    reply.raw.once('close', cleanup);
    reply.raw.once('finish', cleanup);
    const timeoutSignal = requestTimeoutMs > 0 ? AbortSignal.timeout(requestTimeoutMs) : undefined;
    const responseHeaderAbortController = new AbortController();
    const upstreamSignals = [clientAbortController.signal];
    if (timeoutSignal !== undefined) upstreamSignals.push(timeoutSignal);
    if (responseHeaderTimeoutMs > 0) {
      upstreamSignals.push(responseHeaderAbortController.signal);
    }

    // Resolve the traceparent for this request (validate inbound or generate).
    let traceparentValue: string | undefined;
    if (forwardTraceHeaders) {
      const inbound = Array.isArray(request.headers['traceparent'])
        ? request.headers['traceparent'][0]
        : request.headers['traceparent'];
      traceparentValue = validateTraceparent(inbound) ?? generateTraceparent();
      requestTraceparent.set(request.raw, traceparentValue);
    }

    const init: ForwardedRequestInit = {
      method,
      headers: {
        ...headers,
        [REQUEST_ID_HEADER]: request.id,
        // `ips` (only set with trustProxy) is socket-first and stops at the first
        // untrusted hop, so spoofed entries never reach the upstream chain.
        'x-forwarded-for': (request.ips ?? [request.ip]).slice().reverse().join(', '),
        'x-forwarded-host': request.host,
        'x-forwarded-proto': request.protocol,
        'x-keylease-lease-id': decision.lease.leaseId,
        'x-keylease-calls-remaining': String(decision.remainingCalls),
        ...(traceparentValue !== undefined ? { traceparent: traceparentValue } : {}),
        ...(forwardTraceHeaders && typeof request.headers['tracestate'] === 'string'
          ? { tracestate: request.headers['tracestate'] }
          : {}),
      },
      body: payload,
      signal: AbortSignal.any(upstreamSignals),
      redirect: 'manual',
    };

    let responseStreaming = false;
    try {
      if (clientAbortController.signal.aborted) return reply;

      const startTime = performance.now();
      let response: Response;
      const responseHeaderTimer =
        responseHeaderTimeoutMs > 0
          ? setTimeout(
              () =>
                responseHeaderAbortController.abort(
                  new DOMException('upstream response headers timed out', 'TimeoutError'),
                ),
              responseHeaderTimeoutMs,
            )
          : undefined;
      try {
        response = await fetchImpl(target, init);
        if (response.status >= 500) {
          circuitBreaker.recordFailure();
        } else {
          circuitBreaker.recordSuccess();
        }
      } catch (error) {
        if (!clientAbortController.signal.aborted) {
          circuitBreaker.recordFailure();
        }
        recordLatency((performance.now() - startTime) / 1000);
        if (clientAbortController.signal.aborted) return reply;
        const timedOut =
          error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
        request.log.error({ err: error, target }, 'upstream request failed');
        recordOutcome(timedOut ? 'gateway_timeout' : 'bad_gateway');
        return reply
          .code(timedOut ? 504 : 502)
          .type(proxyProblemContentType(problemJson))
          .send(
            proxyProblemBody(
              timedOut ? 504 : 502,
              timedOut ? 'gateway_timeout' : 'bad_gateway',
              timedOut ? 'upstream did not respond in time' : 'upstream is unreachable',
              problemJson,
            ),
          );
      } finally {
        if (responseHeaderTimer !== undefined) clearTimeout(responseHeaderTimer);
      }

      recordLatency((performance.now() - startTime) / 1000);
      recordOutcome('allowed');

      reply.code(response.status);
      if (response.statusText) {
        reply.raw.statusMessage = response.statusText;
      }
      copyResponseHeaders(reply, response.headers);
      reply.header(REQUEST_ID_HEADER, request.id);
      reply.header('x-keylease-lease-id', decision.lease.leaseId);
      reply.header('x-keylease-calls-remaining', String(decision.remainingCalls));

      const emptyBody =
        method === 'HEAD' || response.status === 204 || response.status === 304;
      if (emptyBody || response.body === null) {
        return reply.send();
      }

      if (!response.headers.has('content-type')) {
        reply.type('application/octet-stream');
      }

      upstreamResponseStream = Readable.fromWeb(response.body as WebReadableStream);
      responseStream = upstreamResponseStream.pipe(
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            const current = responseByteCounts.get(request.raw) ?? 0;
            responseByteCounts.set(request.raw, current + chunk.byteLength);
            callback(null, chunk);
          },
        }),
      );
      if (clientAbortController.signal.aborted) {
        responseStream.destroy();
        return reply;
      }
      responseStreaming = true;
      return reply.send(responseStream);
    } finally {
      if (!responseStreaming) cleanup();
    }
  };

  app.get('/healthz', async (_request, reply) => {
    return reply.code(200).type('application/json; charset=utf-8').send({ status: 'ok' });
  });

  app.get('/readyz', async (_request, reply) => {
    const ready = await verifier.isReady();
    if (ready) {
      return reply.code(200).type('application/json; charset=utf-8').send({ status: 'ok' });
    }
    return reply
      .code(503)
      .header('retry-after', String(verificationRetryAfterSeconds))
      .type(proxyProblemContentType(problemJson))
      .send(
        proxyProblemBody(
          503,
          'verification_unavailable',
          'verifier has no cached, reachable state',
          problemJson,
        ),
      );
  });

  if (options.metricsEnabled === true) {
    app.get('/metrics', async (_request, reply) => {
      const verifierStats = verifier.stats();
      const lines: string[] = [
        '# HELP keylease_requests_total Total number of proxy requests by service and outcome',
        '# TYPE keylease_requests_total counter',
      ];
      for (const [outcome, count] of metrics.requestsByOutcome.entries()) {
        lines.push(
          `keylease_requests_total{service="${metricsServiceLabel}",outcome="${escapePrometheusLabelValue(outcome)}"} ${count}`,
        );
      }
      lines.push(
        '',
        '# HELP keylease_requests_allowed_total Total number of requests allowed by lease verifier',
        '# TYPE keylease_requests_allowed_total counter',
        `keylease_requests_allowed_total ${metrics.requestsAllowed}`,
        '',
        '# HELP keylease_requests_denied_total Total number of requests denied by reason',
        '# TYPE keylease_requests_denied_total counter',
      );
      for (const [reason, count] of metrics.requestsDenied.entries()) {
        lines.push(`keylease_requests_denied_total{error="${reason}"} ${count}`);
      }
      lines.push(
        '',
        '# HELP keylease_cache_hits_total Total number of lease cache hits',
        '# TYPE keylease_cache_hits_total counter',
        `keylease_cache_hits_total ${verifierStats.cache.hits}`,
        '',
        '# HELP keylease_cache_misses_total Total number of lease cache misses',
        '# TYPE keylease_cache_misses_total counter',
        `keylease_cache_misses_total ${verifierStats.cache.misses}`,
        '',
        '# HELP keylease_upstream_latency_seconds Upstream request duration in seconds',
        '# TYPE keylease_upstream_latency_seconds histogram',
      );
      for (let i = 0; i < METRICS_LATENCY_BUCKETS.length; i += 1) {
        lines.push(
          `keylease_upstream_latency_seconds_bucket{le="${METRICS_LATENCY_BUCKETS[i]}"} ${metrics.latencyBuckets[i]}`,
        );
      }
      lines.push(
        `keylease_upstream_latency_seconds_bucket{le="+Inf"} ${metrics.latencyCount}`,
        `keylease_upstream_latency_seconds_sum ${metrics.latencySum.toFixed(6)}`,
        `keylease_upstream_latency_seconds_count ${metrics.latencyCount}`,
        '',
      );
      if (options.quotaSink !== undefined) {
        const qs = options.quotaSink.stats();
        lines.push(
          '# HELP keylease_quota_flush_successes_total Total successful on-chain quota commits',
          '# TYPE keylease_quota_flush_successes_total counter',
          `keylease_quota_flush_successes_total ${qs.flushSuccesses}`,
          '',
          '# HELP keylease_quota_flush_failures_total Total failed on-chain quota commits',
          '# TYPE keylease_quota_flush_failures_total counter',
          `keylease_quota_flush_failures_total ${qs.flushFailures}`,
          '',
          '# HELP keylease_quota_pending_calls Calls buffered and not yet committed on-chain',
          '# TYPE keylease_quota_pending_calls gauge',
          `keylease_quota_pending_calls ${qs.pendingCalls}`,
          '',
          '# HELP keylease_quota_pending_leases Distinct leases with calls pending in the current batch',
          '# TYPE keylease_quota_pending_leases gauge',
          `keylease_quota_pending_leases ${qs.pendingLeases}`,
          '',
        );
      }
      return reply
        .code(200)
        .type('text/plain; version=0.0.4; charset=utf-8')
        .send(lines.join('\n'));
    });
  }

  // Fastify auto-exposes a HEAD route for every GET route; registering HEAD
  // explicitly as well would duplicate it.
  const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
  for (const url of ['/', '/*']) {
    app.route({ method: [...methods], url, handler });
  }

  return app;
}

/**
 * Gracefully drains in-flight requests and closes the Fastify instance within timeoutMs.
 */
export async function drainProxyServer(
  app: FastifyInstance,
  timeoutMs = 10_000,
): Promise<'drained' | 'timed_out'> {
  let timer: NodeJS.Timeout;
  const timeoutPromise = new Promise<'timed_out'>((resolve) => {
    timer = setTimeout(() => resolve('timed_out'), timeoutMs);
  });

  const closePromise = (async (): Promise<'drained'> => {
    if (typeof (app as unknown as { drainInFlight?: () => Promise<void> }).drainInFlight === 'function') {
      await (app as unknown as { drainInFlight: () => Promise<void> }).drainInFlight();
    }
    await app.close();
    return 'drained';
  })();

  try {
    const outcome = await Promise.race([closePromise, timeoutPromise]);
    return outcome;
  } finally {
    clearTimeout(timer!);
  }
}
