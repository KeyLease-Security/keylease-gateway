#!/usr/bin/env node
/**
 * `@keylease/proxy` entrypoint.
 *
 * Reads configuration from the environment, wires the Soroban-backed lease
 * verifier to the reverse proxy and starts listening.
 *
 * Environment:
 *   KEYLEASE_UPSTREAM_URL    (required) protected upstream API base URL
 *   KEYLEASE_NETWORK         testnet | mainnet | local (default: testnet)
 *   KEYLEASE_RPC_URL         Soroban RPC endpoint override
 *   KEYLEASE_CONTRACT_ID     keylease-core contract id (required)
 *   KEYLEASE_GATEWAY_SECRET  Stellar seed of the registered gateway account;
 *                            enables on-chain `use_call` quota commits
 *   KEYLEASE_QUOTA_BATCH     calls buffered before a commit (default: 50)
 *   KEYLEASE_QUOTA_FLUSH_MS  periodic commit interval (default: 10000)
 *   KEYLEASE_CACHE_TTL_MS    lease-state cache TTL (default: 30000)
 *   KEYLEASE_UPSTREAM_TIMEOUT_MS per-request upstream timeout in ms; 0 disables
 *                            (default: 15000)
 *   KEYLEASE_RESPONSE_HEADER_TIMEOUT_MS
 *                            upstream response header deadline in ms; 0 disables
 *                            (default: 15000)
 *   KEYLEASE_MAX_BODY_BYTES  maximum request body size in bytes (default: 33554432)
 *   KEYLEASE_KEEP_ALIVE_TIMEOUT_MS inbound socket keep-alive window (default: 72000)
 *   KEYLEASE_REQUEST_TIMEOUT_MS    deadline to receive a whole request (default: 300000);
 *                                  expiry returns 408 request_timeout
 *   KEYLEASE_CORS_ALLOWED_ORIGINS  comma-separated origins or "*" (default: *)
 *   KEYLEASE_CORS_ALLOWED_HEADERS  comma-separated request header allowlist
 *   KEYLEASE_CORS_ALLOW_CREDENTIALS "true" to send allow-credentials (needs explicit origins)
 *   KEYLEASE_CORS_MAX_AGE_SECONDS  preflight cache lifetime (default: 600)
 *   KEYLEASE_TRUST_PROXY     trusted edge proxies for x-forwarded-*: "true", a hop count or
 *                            a comma-separated IP/CIDR list (default: false)
 *   KEYLEASE_MAX_INFLIGHT    max concurrent proxied requests; excess get 503 + Retry-After
 *                            (default: 1024, 0 disables)
 *   KEYLEASE_FORWARD_AUTH    "true" to forward the caller's bearer token
 *   KEYLEASE_FORWARD_HEADERS comma-separated additional request header names to forward
 *   KEYLEASE_FORWARD_TRACE_HEADERS "true" to validate/forward W3C traceparent+tracestate (default: false)
 *   KEYLEASE_METRICS_ENABLED "true" to expose Prometheus metrics on /metrics (default: false)
 *   KEYLEASE_SHUTDOWN_TIMEOUT_MS shutdown drain timeout in ms (default: 10000)
 *   PORT / HOST              listen address (default: 8080 / 0.0.0.0)
 */
import { pathToFileURL } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import { SorobanClient } from '@keylease/cli/soroban';
import {
  buildProxyServer,
  DEFAULT_CORS_ALLOWED_HEADERS,
  DEFAULT_CORS_ALLOWED_METHODS,
  DEFAULT_MAX_IN_FLIGHT,
  DEFAULT_RESPONSE_HEADER_TIMEOUT_MS,
  drainProxyServer,
  type ResolvedCorsOptions,
} from './server.js';
import { LeaseVerifier, type LeaseStateProvider } from './verifier.js';
import { OnChainQuota, QuotaCapacityWarning, type QuotaSink } from './quota.js';

export * from './cache.js';
export * from './quota.js';
export * from './server.js';
export * from './verifier.js';

export interface ProxyEnv {
  KEYLEASE_UPSTREAM_URL?: string | undefined;
  KEYLEASE_NETWORK?: string | undefined;
  KEYLEASE_RPC_URL?: string | undefined;
  KEYLEASE_CONTRACT_ID?: string | undefined;
  KEYLEASE_GATEWAY_SECRET?: string | undefined;
  KEYLEASE_QUOTA_BATCH?: string | undefined;
  KEYLEASE_QUOTA_FLUSH_MS?: string | undefined;
  KEYLEASE_CACHE_TTL_MS?: string | undefined;
  KEYLEASE_UPSTREAM_TIMEOUT_MS?: string | undefined;
  KEYLEASE_RESPONSE_HEADER_TIMEOUT_MS?: string | undefined;
  KEYLEASE_KEEP_ALIVE_TIMEOUT_MS?: string | undefined;
  KEYLEASE_REQUEST_TIMEOUT_MS?: string | undefined;
  KEYLEASE_CORS_ALLOWED_ORIGINS?: string | undefined;
  KEYLEASE_CORS_ALLOWED_HEADERS?: string | undefined;
  KEYLEASE_CORS_ALLOW_CREDENTIALS?: string | undefined;
  KEYLEASE_CORS_MAX_AGE_SECONDS?: string | undefined;
  KEYLEASE_TRUST_PROXY?: string | undefined;
  KEYLEASE_FORWARD_AUTH?: string | undefined;
  KEYLEASE_FORWARD_HEADERS?: string | undefined;
  KEYLEASE_METRICS_ENABLED?: string | undefined;
  KEYLEASE_SHUTDOWN_TIMEOUT_MS?: string | undefined;
  KEYLEASE_MAX_BODY_BYTES?: string | undefined;
  KEYLEASE_MAX_INFLIGHT?: string | undefined;
  KEYLEASE_SERVICE_ID?: string | undefined;
  KEYLEASE_RATE_LIMIT_PER_MINUTE?: string | undefined;
  KEYLEASE_CIRCUIT_BREAKER_THRESHOLD?: string | undefined;
  KEYLEASE_CIRCUIT_BREAKER_COOLDOWN_MS?: string | undefined;
  KEYLEASE_FORWARD_TRACE_HEADERS?: string | undefined;
  KEYLEASE_KEEP_ALIVE_TIMEOUT_MS?: string | undefined;
  KEYLEASE_REQUEST_TIMEOUT_MS?: string | undefined;
  KEYLEASE_CORS_ALLOWED_ORIGINS?: string | undefined;
  KEYLEASE_CORS_ALLOWED_HEADERS?: string | undefined;
  KEYLEASE_CORS_ALLOW_CREDENTIALS?: string | undefined;
  KEYLEASE_CORS_MAX_AGE_SECONDS?: string | undefined;
  PORT?: string | undefined;
  HOST?: string | undefined;
}

export class ProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProxyConfigError';
  }
}

export interface ResolvedConfig {
  upstream: string;
  host: string;
  port: number;
  cacheTtlMs: number;
  keepAliveTimeoutMs: number;
  /** Deadline for receiving a complete inbound request; must be positive. */
  incomingRequestTimeoutMs: number;
  /** Per-request upstream timeout in milliseconds; 0 disables it. */
  requestTimeoutMs: number;
  /** Upstream response header deadline in milliseconds; 0 disables it. */
  responseHeaderTimeoutMs: number;
  cors: ResolvedCorsOptions;
  forwardAuthorization: boolean;
  forwardHeaders: string[];
  trustProxy: boolean | number | string[];
  metricsEnabled: boolean;
  shutdownTimeoutMs: number;
  gatewaySecret: string | null;
  quotaBatch: number;
  quotaFlushMs: number;
  maxBodyBytes: number;
  maxInFlight: number;
  serviceId?: string | undefined;
  rateLimitPerMinute: number;
  circuitBreakerThreshold: number;
  circuitBreakerCooldownMs: number;
  /** Forward W3C trace headers upstream, generating one when absent. */
  forwardTraceHeaders: boolean;
  /** Fastify inbound socket keep-alive window in milliseconds. */
  keepAliveTimeoutMs: number;
  /** Browser CORS policy applied to preflight and forwarded responses. */
  cors: ResolvedCorsOptions;
}

export const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024; // 32 MiB
export const MAX_BODY_BYTES_LIMIT = 1024 * 1024 * 1024; // 1 GiB

/** Hard ceiling for the lease-state cache TTL: 5 minutes. */
export const MAX_CACHE_TTL_MS = 5 * 60 * 1000;
/** Hard ceiling for the periodic quota flush interval: 5 minutes. */
export const MAX_QUOTA_FLUSH_MS = 5 * 60 * 1000;
/** Hard ceiling for the buffered quota batch size. */
export const MAX_QUOTA_BATCH = 10_000;

export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 72_000;
export const MAX_KEEP_ALIVE_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_INCOMING_REQUEST_TIMEOUT_MS = 300_000;
export const MAX_REQUEST_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour

export const DEFAULT_CORS_MAX_AGE_SECONDS = 600;
export const MAX_CORS_MAX_AGE_SECONDS = 86_400; // 24 hours

/**
 * Parses an integer environment value, rejecting non-integers, values below
 * `min` and values above `max` so configuration mistakes fail at startup.
 */
function boundedInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  options: { min?: number; max?: number } = {},
): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  const min = options.min ?? 1;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isInteger(value) || value < min || value > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `between ${min} and ${max}`;
    throw new ProxyConfigError(`${name} "${raw}" must be an integer ${range}`);
  }
  return value;
}

function positiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const value = raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new ProxyConfigError(`${name} "${raw}" must be a positive integer`);
  }
  return value;
}

function nonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const value = raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new ProxyConfigError(`${name} "${raw}" must be a non-negative integer (0 disables it)`);
  }
  return value;
}

function parseTrustProxy(raw: string | undefined): boolean | number | string[] {
  const value = raw?.trim();
  if (value === undefined || value === '' || value === 'false') return false;
  if (value === 'true') return true;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    return hops === 0 ? false : hops;
  }
  const entries = value.split(',').map((entry) => entry.trim());
  if (entries.some((entry) => !/^[0-9a-fA-F.:]+(\/\d{1,3})?$/.test(entry))) {
    throw new ProxyConfigError(
      `KEYLEASE_TRUST_PROXY "${raw ?? ''}" must be "true", "false", a hop count or a comma-separated IP/CIDR list`,
    );
  }
  return entries;
}

function parseForwardHeaders(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  return raw
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0);
}

const CORS_ORIGIN_WILDCARD = '*';

function parseCorsOrigins(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [CORS_ORIGIN_WILDCARD];

  const origins = raw.split(',').map((origin) => origin.trim());
  if (origins.some((origin) => origin.length === 0)) {
    throw new ProxyConfigError('KEYLEASE_CORS_ALLOWED_ORIGINS must contain valid origins');
  }
  if (origins.includes(CORS_ORIGIN_WILDCARD)) {
    if (origins.length !== 1) {
      throw new ProxyConfigError('KEYLEASE_CORS_ALLOWED_ORIGINS cannot combine "*" with origins');
    }
    return [CORS_ORIGIN_WILDCARD];
  }

  return origins.map((origin) => {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new ProxyConfigError(
        `KEYLEASE_CORS_ALLOWED_ORIGINS "${origin}" must be an http or https origin`,
      );
    }
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.pathname !== '/' ||
      url.search.length > 0 ||
      url.hash.length > 0
    ) {
      throw new ProxyConfigError(
        `KEYLEASE_CORS_ALLOWED_ORIGINS "${origin}" must be an http or https origin without a path`,
      );
    }
    return url.origin;
  });
}

function parseCorsHeaders(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [...DEFAULT_CORS_ALLOWED_HEADERS];

  const headers = raw.split(',').map((header) => header.trim().toLowerCase());
  const isHeaderToken = (header: string) => /^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(header);
  if (
    headers.some((header) => header.length === 0 || (header !== '*' && !isHeaderToken(header))) ||
    (headers.includes('*') && headers.length > 1)
  ) {
    throw new ProxyConfigError(
      'KEYLEASE_CORS_ALLOWED_HEADERS must be a comma-separated list of valid header names',
    );
  }
  return headers;
}

export function resolveConfig(env: ProxyEnv): ResolvedConfig {
  const upstream = env.KEYLEASE_UPSTREAM_URL;
  if (!upstream) {
    throw new ProxyConfigError('KEYLEASE_UPSTREAM_URL is required (protected API base URL)');
  }
  try {
    new URL(upstream);
  } catch {
    throw new ProxyConfigError(`KEYLEASE_UPSTREAM_URL "${upstream}" is not a valid URL`);
  }

  const port = env.PORT === undefined ? 8080 : Number(env.PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new ProxyConfigError(`PORT "${env.PORT ?? ''}" is not a valid port number`);
  }

  const cacheTtlMs = boundedInt(env.KEYLEASE_CACHE_TTL_MS, 30_000, 'KEYLEASE_CACHE_TTL_MS', {
    max: MAX_CACHE_TTL_MS,
  });

  const maxBodyBytes = boundedInt(
    env.KEYLEASE_MAX_BODY_BYTES,
    DEFAULT_MAX_BODY_BYTES,
    'KEYLEASE_MAX_BODY_BYTES',
    { max: MAX_BODY_BYTES_LIMIT },
  );

  const maxInFlight =
    env.KEYLEASE_MAX_INFLIGHT === undefined
      ? DEFAULT_MAX_IN_FLIGHT
      : Number(env.KEYLEASE_MAX_INFLIGHT);
  if (!Number.isInteger(maxInFlight) || maxInFlight < 0) {
    throw new ProxyConfigError(
      `KEYLEASE_MAX_INFLIGHT "${env.KEYLEASE_MAX_INFLIGHT ?? ''}" must be a non-negative integer (0 disables the cap)`,
    );
  }

  const rawServiceId = env.KEYLEASE_SERVICE_ID?.trim();
  const serviceId = rawServiceId && rawServiceId.length > 0 ? rawServiceId : undefined;

  const rateLimitPerMinute = nonNegativeInt(
    env.KEYLEASE_RATE_LIMIT_PER_MINUTE,
    0,
    'KEYLEASE_RATE_LIMIT_PER_MINUTE',
  );

  const circuitBreakerThreshold = nonNegativeInt(
    env.KEYLEASE_CIRCUIT_BREAKER_THRESHOLD,
    5,
    'KEYLEASE_CIRCUIT_BREAKER_THRESHOLD',
  );

  const circuitBreakerCooldownMs = positiveInt(
    env.KEYLEASE_CIRCUIT_BREAKER_COOLDOWN_MS,
    30_000,
    'KEYLEASE_CIRCUIT_BREAKER_COOLDOWN_MS',
  );

  const keepAliveTimeoutMs = boundedInt(
    env.KEYLEASE_KEEP_ALIVE_TIMEOUT_MS,
    DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
    'KEYLEASE_KEEP_ALIVE_TIMEOUT_MS',
    { max: MAX_KEEP_ALIVE_TIMEOUT_MS },
  );
  const incomingRequestTimeoutMs = boundedInt(
    env.KEYLEASE_REQUEST_TIMEOUT_MS,
    DEFAULT_INCOMING_REQUEST_TIMEOUT_MS,
    'KEYLEASE_REQUEST_TIMEOUT_MS',
    { max: MAX_REQUEST_TIMEOUT_MS },
  );
  const requestTimeoutMs = nonNegativeInt(
    env.KEYLEASE_UPSTREAM_TIMEOUT_MS,
    DEFAULT_REQUEST_TIMEOUT_MS,
    'KEYLEASE_UPSTREAM_TIMEOUT_MS',
  );

  const corsOrigins = parseCorsOrigins(env.KEYLEASE_CORS_ALLOWED_ORIGINS);
  const corsAllowCredentials = env.KEYLEASE_CORS_ALLOW_CREDENTIALS === 'true';
  if (corsAllowCredentials && corsOrigins.includes(CORS_ORIGIN_WILDCARD)) {
    throw new ProxyConfigError(
      'KEYLEASE_CORS_ALLOW_CREDENTIALS requires explicit KEYLEASE_CORS_ALLOWED_ORIGINS (a wildcard origin cannot be combined with credentials)',
    );
  }
  const cors: ResolvedCorsOptions = {
    allowedOrigins: corsOrigins,
    allowedHeaders: parseCorsHeaders(env.KEYLEASE_CORS_ALLOWED_HEADERS),
    allowedMethods: [...DEFAULT_CORS_ALLOWED_METHODS],
    allowCredentials: corsAllowCredentials,
    maxAgeSeconds: boundedInt(
      env.KEYLEASE_CORS_MAX_AGE_SECONDS,
      DEFAULT_CORS_MAX_AGE_SECONDS,
      'KEYLEASE_CORS_MAX_AGE_SECONDS',
      { min: 0, max: MAX_CORS_MAX_AGE_SECONDS },
    ),
  };

  return {
    upstream,
    host: env.HOST ?? '0.0.0.0',
    port,
    cacheTtlMs,
    keepAliveTimeoutMs,
    incomingRequestTimeoutMs,
    requestTimeoutMs,
    responseHeaderTimeoutMs: nonNegativeInt(
      env.KEYLEASE_RESPONSE_HEADER_TIMEOUT_MS,
      DEFAULT_RESPONSE_HEADER_TIMEOUT_MS,
      'KEYLEASE_RESPONSE_HEADER_TIMEOUT_MS',
    ),
    cors,
    forwardAuthorization: env.KEYLEASE_FORWARD_AUTH === 'true',
    forwardHeaders: parseForwardHeaders(env.KEYLEASE_FORWARD_HEADERS),
    trustProxy: parseTrustProxy(env.KEYLEASE_TRUST_PROXY),
    metricsEnabled: env.KEYLEASE_METRICS_ENABLED === 'true',
    shutdownTimeoutMs: boundedInt(
      env.KEYLEASE_SHUTDOWN_TIMEOUT_MS,
      10_000,
      'KEYLEASE_SHUTDOWN_TIMEOUT_MS',
    ),
    gatewaySecret: env.KEYLEASE_GATEWAY_SECRET ?? null,
    quotaBatch: boundedInt(env.KEYLEASE_QUOTA_BATCH, 50, 'KEYLEASE_QUOTA_BATCH', {
      max: MAX_QUOTA_BATCH,
    }),
    quotaFlushMs: boundedInt(env.KEYLEASE_QUOTA_FLUSH_MS, 10_000, 'KEYLEASE_QUOTA_FLUSH_MS', {
      max: MAX_QUOTA_FLUSH_MS,
    }),
    maxBodyBytes,
    maxInFlight,
    serviceId,
    rateLimitPerMinute,
    circuitBreakerThreshold,
    circuitBreakerCooldownMs,
    forwardTraceHeaders: env.KEYLEASE_FORWARD_TRACE_HEADERS === 'true',
  };
}

/**
 * Secret-free view of the resolved configuration, safe to log at startup.
 * The gateway secret is reduced to a boolean and the upstream URL is stripped
 * of credentials, query and fragment.
 */
export function describeConfig(config: ResolvedConfig): Record<string, unknown> {
  const url = new URL(config.upstream);
  return {
    upstream: `${url.protocol}//${url.host}${url.pathname}`,
    host: config.host,
    port: config.port,
    cacheTtlMs: config.cacheTtlMs,
    keepAliveTimeoutMs: config.keepAliveTimeoutMs,
    incomingRequestTimeoutMs: config.incomingRequestTimeoutMs,
    requestTimeoutMs: config.requestTimeoutMs,
    keepAliveTimeoutMs: config.keepAliveTimeoutMs,
    cors: config.cors,
    responseHeaderTimeoutMs: config.responseHeaderTimeoutMs,
    cors: config.cors,
    forwardAuthorization: config.forwardAuthorization,
    forwardHeaders: config.forwardHeaders,
    trustProxy: config.trustProxy,
    metricsEnabled: config.metricsEnabled,
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    onChainQuotaCommits: config.gatewaySecret !== null,
    quotaBatch: config.quotaBatch,
    quotaFlushMs: config.quotaFlushMs,
    maxBodyBytes: config.maxBodyBytes,
    maxInFlight: config.maxInFlight,
    serviceId: config.serviceId ?? null,
    rateLimitPerMinute: config.rateLimitPerMinute,
    circuitBreakerThreshold: config.circuitBreakerThreshold,
    circuitBreakerCooldownMs: config.circuitBreakerCooldownMs,
    forwardTraceHeaders: config.forwardTraceHeaders,
  };
}

export function providerFromClient(
  client: Pick<SorobanClient, 'getLeaseState'>,
): LeaseStateProvider {
  return {
    getLeaseState: (leaseId: string) => client.getLeaseState(leaseId),
  };
}

/**
 * Builds the on-chain quota sink. Without a gateway secret the proxy still
 * enforces quota locally, but `calls_used` on chain only moves at settlement.
 */
export function quotaSinkFrom(
  client: Pick<SorobanClient, 'useCalls'>,
  config: Pick<ResolvedConfig, 'gatewaySecret' | 'quotaBatch' | 'quotaFlushMs'>,
  logger: { warn: (obj: unknown, msg?: string) => void } = { warn: () => {} },
): QuotaSink | undefined {
  if (config.gatewaySecret === null) return undefined;

  let gateway: Keypair;
  try {
    gateway = Keypair.fromSecret(config.gatewaySecret);
  } catch {
    throw new ProxyConfigError(
      'KEYLEASE_GATEWAY_SECRET is not a valid Stellar secret seed (starts with "S")',
    );
  }

  return new OnChainQuota({
    batchSize: config.quotaBatch,
    flushIntervalMs: config.quotaFlushMs,
    committer: {
      useCalls: (leaseId: string, count: number) => client.useCalls(leaseId, count, gateway),
    },
    onError: (error, leaseId, count) => {
      logger.warn(
        { err: error, leaseId, count },
        error instanceof QuotaCapacityWarning
          ? 'on-chain quota lease limit reached; flushing pending calls early'
          : 'on-chain quota commit failed; calls requeued',
      );
    },
  });
}

export function attachSignalHandlers(
  drain: () => Promise<'drained' | 'timed_out'>,
  options: {
    logger?: { info: (msg: string) => void };
    exit?: (code: number) => void;
    processObj?: Pick<NodeJS.Process, 'on' | 'removeListener'>;
  } = {},
): () => void {
  const proc = options.processObj ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let shuttingDown = false;

  const onSignal = async (signal: string) => {
    if (shuttingDown) {
      options.logger?.info(`received second ${signal}; forcing immediate exit`);
      exit(1);
      return;
    }
    shuttingDown = true;
    options.logger?.info(`received ${signal}; draining in-flight requests...`);
    try {
      const outcome = await drain();
      options.logger?.info(`shutdown complete: ${outcome}`);
      exit(outcome === 'drained' ? 0 : 1);
    } catch {
      options.logger?.info('shutdown failed with error');
      exit(1);
    }
  };

  const onSigterm = () => void onSignal('SIGTERM');
  const onSigint = () => void onSignal('SIGINT');

  proc.on('SIGTERM', onSigterm);
  proc.on('SIGINT', onSigint);

  return () => {
    proc.removeListener('SIGTERM', onSigterm);
    proc.removeListener('SIGINT', onSigint);
  };
}

/** Starts the proxy; resolves once the socket is listening. */
export async function startProxy(env: ProxyEnv = process.env): Promise<{
  close: () => Promise<void>;
  drain: (timeoutMs?: number) => Promise<'drained' | 'timed_out'>;
  url: string;
  verifier: LeaseVerifier;
}> {
  const config = resolveConfig(env);
  const client = SorobanClient.fromEnv(env);
  const quotaSink = quotaSinkFrom(client, config);
  const verifier = new LeaseVerifier({
    provider: providerFromClient(client),
    cacheTtlMs: config.cacheTtlMs,
    serviceId: config.serviceId,
    rateLimitPerMinute: config.rateLimitPerMinute,
    ...(quotaSink === undefined ? {} : { quotaSink }),
  });
  const app = buildProxyServer({
    upstream: config.upstream,
    verifier,
    forwardAuthorization: config.forwardAuthorization,
    forwardHeaders: config.forwardHeaders,
    trustProxy: config.trustProxy,
    cors: config.cors,
    metricsEnabled: config.metricsEnabled,
    keepAliveTimeoutMs: config.keepAliveTimeoutMs,
    incomingRequestTimeoutMs: config.incomingRequestTimeoutMs,
    requestTimeoutMs: config.requestTimeoutMs,
    keepAliveTimeoutMs: config.keepAliveTimeoutMs,
    cors: config.cors,
    responseHeaderTimeoutMs: config.responseHeaderTimeoutMs,
    maxBodyBytes: config.maxBodyBytes,
    maxInFlight: config.maxInFlight,
    circuitBreakerThreshold: config.circuitBreakerThreshold,
    circuitBreakerCooldownMs: config.circuitBreakerCooldownMs,
    forwardTraceHeaders: config.forwardTraceHeaders,
    quotaSink: quotaSink instanceof OnChainQuota ? quotaSink : undefined,
    logger: true,
  });
  app.log.info({ config: describeConfig(config) }, 'configuration');

  const address = await app.listen({ host: config.host, port: config.port });
  app.log.info(`listening on ${address}`);

  const drain = async (timeoutMs = config.shutdownTimeoutMs): Promise<'drained' | 'timed_out'> => {
    const outcome = await drainProxyServer(app, timeoutMs);
    await quotaSink?.close();
    return outcome;
  };

  const removeSignalHandlers = attachSignalHandlers(drain, {
    logger: {
      info: (msg) => app.log.info(msg),
    },
  });

  return {
    url: address,
    verifier,
    drain,
    close: async () => {
      removeSignalHandlers();
      await quotaSink?.close();
      await app.close();
    },
  };
}

const entryPoint = process.argv[1];
if (entryPoint !== undefined && import.meta.url === pathToFileURL(entryPoint).href) {
  startProxy().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`keylease-proxy: ${message}\n`);
    process.exitCode = 1;
  });
}
