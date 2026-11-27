#!/usr/bin/env bash
# Backup → wipe volumes → restore drill (SPEC §14, Phase 6). Run against a stack that has data
# (e.g. after the e2e suite). Exits non-zero unless the restored store is identical: the data
# fingerprint matches the backup and every media object is back.
#
#   COMPOSE_FILE=docker-compose.yml:docker-compose.e2e.yml ./scripts/restore-drill.sh
set -euo pipefail
cd "$(dirname "$0")/.."
DC="docker compose"
CLI="node dist/cli.js"
OUT="${DRILL_DIR:-$(mktemp -d)}/backup"

echo "→ quiescing writers"
$DC stop worker storefront admin >/dev/null

echo "→ taking a backup"
ID=$($DC exec -T api $CLI backup:create | tail -n1)
echo "   backup $ID"
$DC exec -T api rm -rf /tmp/drill
$DC exec -T api $CLI backup:download "$ID" /tmp/drill
rm -rf "$OUT" && mkdir -p "$(dirname "$OUT")"
$DC cp "api:/tmp/drill" "$OUT"
EXPECTED=$(node -e "console.log(require('$OUT/manifest.json').fingerprint)")
echo "   fingerprint $EXPECTED"

echo "→ wiping every volume"
$DC down -v --remove-orphans >/dev/null

echo "→ booting an empty install"
$DC up -d --wait >/dev/null
$DC stop worker storefront admin >/dev/null
$DC cp "$OUT" "api:/tmp/restore"

echo "→ restoring"
# backup:restore exits 1 unless the fingerprint matches and no media object is missing.
$DC exec -T api $CLI backup:restore /tmp/restore --yes
# Checked again before any writer (worker, shoppers) starts.
ACTUAL=$($DC exec -T api $CLI backup:fingerprint | tail -n1)
if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "✗ restored fingerprint $ACTUAL differs from backup $EXPECTED" >&2
  exit 1
fi
$DC restart api >/dev/null
$DC up -d --wait >/dev/null
echo "✓ restored store is identical ($ACTUAL)"
