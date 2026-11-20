# Contributing

Thanks for helping! Shopkit is a pnpm + Turborepo monorepo (Node 22, TypeScript strict).

```bash
pnpm install
docker compose -f docker-compose.dev.yml up -d   # Postgres + Redis for development
pnpm dev
```

Before a pull request:

```bash
pnpm lint && pnpm typecheck && pnpm test   # tests use testcontainers (Docker required)
pnpm sdk:check                             # regenerate with `pnpm openapi` if the API changed
pnpm e2e                                   # against a running stack, see DEVELOPMENT
```

Rules of the codebase (from the SPEC):

- Business logic lives in `packages/core`; routes and React components stay thin.
- Every tenant table has `store_id`; money is integer minor units + currency; ids are UUIDv7.
- Side effects after a DB write go through the outbox, never inline.
- Provider secrets only through `packages/crypto`; never log or return them.
- New providers implement the adapter interface and register in the registry; settings forms come from their
  zod schemas. Consider shipping one as an [app](./APPS.md) instead.
- Ask before adding a dependency; small commits, one feature each, tests in the same commit.
- Architecture changes need an entry in [DECISIONS](./DECISIONS.md).

Security issues: see `SECURITY.md` — please report privately.
