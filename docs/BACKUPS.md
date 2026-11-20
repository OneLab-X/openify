# Backups & restore

**Settings → Backups** schedules backups (default: daily, keep 7). Each backup is a folder `backups/<id>/` in the
active storage provider with:

- `db.dump` — `pg_dump` custom format, compressed;
- `manifest.json` — every media object (key, size, checksum) and a data **fingerprint**;
- `media/` — copies of media stored on local disk (S3/R2/… media stays in the bucket).

The master key is **not** included: keep `.env` safe separately. Keep backups off the server too (use S3-type
storage, or copy them with `backup:download`).

## Commands

```bash
docker compose exec api node dist/cli.js backup:create          # take one now
docker compose exec api node dist/cli.js backup:list
docker compose exec api node dist/cli.js backup:download <id> /tmp/b
docker compose cp api:/tmp/b ./backup-<id>
```

(`pnpm shopkit <command>` in a development checkout.)

## Restore

```bash
docker compose up -d --wait                       # fresh or existing install, same .env
docker compose stop worker storefront admin
docker compose cp ./backup-<id> api:/tmp/restore
docker compose exec api node dist/cli.js backup:restore /tmp/restore --yes
docker compose restart api && docker compose up -d
```

`backup:restore` replaces the whole database, puts local media back and prints whether the restored data matches
the backup's fingerprint (non-zero exit when it does not, or when media is missing).

## Restore drill

`scripts/restore-drill.sh` does backup → `docker compose down -v` → fresh install → restore → fingerprint check.
CI runs it after the e2e suite on every pull request.
