# Scaling & load test

- **Stateless services**: run more `api`, `storefront`, `worker` and `admin` replicas
  (`docker compose up -d --scale api=3 --scale worker=2`, or the Helm HPAs). Media must then live in shared
  storage (S3-type), not on a local volume.
- **Read replica**: set `DATABASE_REPLICA_URL` and storefront catalog reads (products, collections, search,
  facets, translations) go to the replica; carts, checkout and admin stay on the primary. Expect replica lag of
  up to a few seconds on new products.
- **PgBouncer**: `--profile pgbouncer`, then `SHOPKIT_DATABASE_URL=postgres://shopkit:…@pgbouncer:6432/shopkit`.
  Transaction pooling is safe: Shopkit holds no session state (only transaction-scoped advisory locks; migrations
  connect directly).
- **Caching**: storefront pages render per request on top of Next's tag-cached API reads, invalidated by the
  worker from outbox events.

## Load test (k6)

`e2e/load/storefront.js` runs two scenarios against a filled shop:

| Scenario | Load | Target (threshold) |
|---|---|---|
| Product page (`GET /products/:handle`, SSR) | ramp to 50 VUs, 60 s steady | p95 < 500 ms, p99 < 1.2 s, > 40 req/s |
| Checkout (add to cart → start checkout → address + totals) | 20 VUs, 80 s | each step p95 < 800 ms |
| Both | | HTTP errors < 1 %, failed flows < 1 % |

```bash
k6 run -e BASE_URL=https://localhost:8443 e2e/load/storefront.js
```

CI runs it after the e2e suite (GitHub `ubuntu-latest`, 4 vCPU, the whole stack on one machine); the job fails
when a threshold is missed. Results are recorded below.

### Results

| Date | Where | Product p95 | Product req/s | Checkout step p95 | Errors |
|---|---|---|---|---|---|
| _see the latest CI run_ | | | | | |
