# Upgrading

Shopkit images are tagged with semantic versions (`0.6.0`, `0.6`, and `1` from 1.0 on).

## Docker Compose

1. Back up (Settings → Backups → Back up now) and keep `.env`.
2. Read the notes for every version you skip below.
3. Set `SHOPKIT_VERSION=<new>` in `.env`, then `docker compose pull && docker compose up -d --wait`.
   The `migrate` service applies forward-only migrations before the api starts.

Downgrading is not supported after migrations ran: restore the pre-upgrade backup instead.

## Helm

`helm upgrade shop deploy/helm/shopkit --reuse-values --set image.tag=<new>`.

## Version notes

### 0.6.0 (Phase 6)

- New tables: `api_keys` columns, `webhook_subscriptions`, `webhook_deliveries`, `apps`, `app_installations`,
  `import_refs`, `translations`, `backups` — applied automatically.
- api and worker images now include the PostgreSQL 17 client (backups) and start with
  `node --import ./dist/telemetry.js`; custom commands must keep that flag to get traces.
- The storefront and admin send a nonce Content-Security-Policy. Custom code that injects inline scripts must
  use the nonce (`x-nonce` request header) — third-party analytics configured in Settings keep working.
- New permissions `settings:api`, `settings:apps`, `settings:backups`, `settings:imports` (owner has all; the
  Admin role gets api and imports). Grant them to custom roles as needed.
- Admin API keys work only on `/api/admin/v1/*`.
