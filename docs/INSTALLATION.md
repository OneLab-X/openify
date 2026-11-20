# Installation

## Docker Compose (one server)

Requirements: Docker with Compose v2, 2 GB RAM, a domain pointing at the server (or `localhost`).

```bash
git clone https://github.com/OneLab-X/openify shopkit && cd shopkit
./scripts/install.sh                 # asks for domain + email, writes .env, starts everything
docker compose logs api | grep "setup token"
```

Open `https://<domain>/admin/setup`, paste the token and follow the wizard (owner account, storage, store
details, payments, email, analytics, shipping & tax, launch).

**Back up `.env`.** It holds `SHOPKIT_MASTER_KEY`; without it stored provider secrets cannot be decrypted, and
backups do not contain it.

To run released images instead of building locally, set in `.env`:

```bash
SHOPKIT_IMAGE_PREFIX=ghcr.io/onelab-x/openify
SHOPKIT_VERSION=0.6.0
```

then `docker compose pull && docker compose up -d`.

### Optional profiles

| Profile | Adds |
|---|---|
| `minio` | Local S3-compatible storage |
| `meilisearch` | Meilisearch storefront search (set `MEILISEARCH_URL`) |
| `pgbouncer` | Connection pooler — set `SHOPKIT_DATABASE_URL=postgres://shopkit:…@pgbouncer:6432/shopkit` ([Scaling](./SCALING.md)) |
| `observability` | Prometheus (`:9090`) + Grafana (`:3300`) with the Shopkit dashboard ([Observability](./OBSERVABILITY.md)) |

`docker compose --profile observability up -d`

## Kubernetes

See [Kubernetes (Helm)](./KUBERNETES.md).

## Environment reference

| Variable | Used by | Purpose |
|---|---|---|
| `PUBLIC_URL` | all | Public base URL |
| `SHOPKIT_MASTER_KEY`, `SHOPKIT_MASTER_KEY_VERSION` | api, worker | Envelope-encryption key ring |
| `SESSION_SECRET`, `REVALIDATE_SECRET` | api, worker, storefront | Signing and internal auth |
| `DATABASE_URL` / `SHOPKIT_DATABASE_URL` | api, worker | Postgres (direct or through PgBouncer) |
| `DATABASE_REPLICA_URL` | api | Optional read replica for storefront catalog reads |
| `REDIS_URL` | api, worker | Queues, sessions, cache, rate limits |
| `SHOPKIT_APPS_DIR` | api, worker | App packages folder (default `/data/apps`) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | api, worker | Send traces to an OTLP/HTTP collector |
| `METRICS_TOKEN` | api | Bearer token for `/metrics` |
| `RATE_LIMIT_PER_IP` | api | Requests per minute per IP (default 600) |
| `BACKUP_CHECK_INTERVAL_MS` | worker | How often a due scheduled backup is checked |
