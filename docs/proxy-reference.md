# Proxy reference

The `keylease-proxy` package exposes a Prometheus scrape endpoint at `/metrics`
when `KEYLEASE_METRICS_ENABLED=true`. Metrics are **disabled by default**, and
`/metrics` is not registered at all when the flag is off.

`/metrics` is unauthenticated like `/healthz` and `/readyz`, but it is separate
from the proxied catch-all routes so scrapes are not counted in
`keylease_requests_total` and never consume lease quota.

## Prometheus metrics

The endpoint serves the Prometheus text exposition format
(`text/plain; version=0.0.4`). The following metrics are exported:

| Metric | Type | Labels | Description |
| --- | --- | --- | --- |
| `keylease_requests_total` | counter | none | Total requests handled by the proxy route, including CORS preflights, denied requests and requests rejected while open/half-open or overloaded |
| `keylease_requests_allowed_total` | counter | none | Requests that passed lease verification and were forwarded upstream |
| `keylease_requests_denied_total` | counter | `error` | Requests rejected by the circuit breaker or lease verifier, partitioned by denial reason |
| `keylease_cache_hits_total` | counter | none | Lease-state cache hits served without an RPC read |
| `keylease_cache_misses_total` | counter | none | Lease-state cache misses that required verification or an RPC read |
| `keylease_upstream_latency_seconds` | histogram | `le` | Time from starting the upstream fetch until response headers arrive (or the fetch fails), in seconds |
| `keylease_quota_flush_successes_total` | counter | none | Successful on-chain quota commits; exported only when an on-chain quota sink is configured |
| `keylease_quota_flush_failures_total` | counter | none | Failed on-chain quota commits whose calls were requeued; exported only when an on-chain quota sink is configured |
| `keylease_quota_pending_calls` | gauge | none | Calls buffered locally and not yet committed on chain; exported only when an on-chain quota sink is configured |
| `keylease_quota_pending_leases` | gauge | none | Distinct leases with calls pending in the current batch; exported only when an on-chain quota sink is configured |

### `keylease_requests_denied_total{error}` values

`error` is the denial reason returned in the JSON error body. It can be:

- Verifier denials: `missing_token`, `invalid_authorization`, `invalid_token`,
  `token_expired`, `token_lifetime_exceeded`, `token_lease_mismatch`,
  `lease_not_found`, `verification_unavailable`, `lease_inactive`,
  `lease_expired`, `consumer_mismatch`, `quota_exhausted`,
  `lease_service_mismatch`, `rate_limited`
- Circuit breaker fail-fast: `upstream_unavailable`

A label value only gets a series after at least one request was denied with
that reason.

### `keylease_upstream_latency_seconds` buckets

The histogram uses the fixed bucket boundaries `0.005`, `0.01`, `0.025`,
`0.05`, `0.1`, `0.25`, `0.5`, `1`, `2.5`, `5` and `10` seconds, plus `+Inf`.
It exports the standard `_bucket`, `_sum` and `_count` series for allowed
requests that reached the upstream, including failed or timed-out fetches.

## Enabling and scraping

Start the proxy with metrics enabled:

```bash
KEYLEASE_METRICS_ENABLED=true keylease-proxy
```

Verify the output locally:

```bash
curl -sS http://127.0.0.1:8080/metrics | grep '^keylease_'
```

Example Prometheus scrape configuration:

```yaml
scrape_configs:
  - job_name: keylease-gateway
    metrics_path: /metrics
    scrape_interval: 15s
    static_configs:
      - targets: ['proxy:8080']
```

The quota metrics (`keylease_quota_*`) appear once `KEYLEASE_GATEWAY_SECRET` is
configured and the proxy has an active on-chain quota sink.
