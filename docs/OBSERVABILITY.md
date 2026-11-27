# Observability

## Logs

api and worker log JSON with pino. Every API request has a request id (`reqId` in logs, `X-Request-Id` on the
response; an incoming `X-Request-Id` from a proxy is kept). With tracing on, log lines carry `traceId`.
Credentials, cookies and secret-looking fields are redacted.

## Health

| Endpoint | Service | Meaning |
|---|---|---|
| `GET /healthz` | api :4000, worker :4100 | Process is up (worker: dispatch loop healthy) |
| `GET /readyz` | api :4000, worker :4100 | Postgres and Redis reachable |
| `GET /api/health`, `/api/ready` | api (through Caddy) | Same, for external monitors |

## Metrics

Prometheus text format on `GET /metrics` (api :4000 and worker :4100, not routed by Caddy; optional
`METRICS_TOKEN`).

| Metric | Labels |
|---|---|
| `shopkit_http_requests_total`, `shopkit_http_request_duration_seconds` | method, route, status |
| `shopkit_queue_jobs` | queue, state (waiting/active/delayed/failed) |
| `shopkit_jobs_total`, `shopkit_job_failures_total`, `shopkit_jobs_dead_lettered_total`, `shopkit_job_duration_seconds` | queue |
| `shopkit_outbox_pending`, `shopkit_outbox_oldest_pending_seconds` | — |
| `shopkit_payment_webhook_lag_seconds` (order created → payment webhook applied), `shopkit_payment_webhooks_total` | provider, outcome |

`docker compose --profile observability up -d` starts Prometheus and Grafana (http://127.0.0.1:3300, admin /
`GRAFANA_ADMIN_PASSWORD`) with the **Shopkit overview** dashboard (`docker/observability/grafana/dashboards`).

## Traces

Set `OTEL_EXPORTER_OTLP_ENDPOINT` (e.g. `http://otel-collector:4318`) for api and worker. Spans cover HTTP,
Postgres, Redis and outgoing fetch calls. A trace continues from the API request into the worker: the outbox
event stores the W3C trace context and every queue job created from it runs in a span of the same trace.
