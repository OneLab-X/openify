#!/usr/bin/env bash
# Deploys the Helm chart to a local kind cluster with locally built images and checks the
# install comes up (api ready, setup token issued, storefront and admin answering).
# Used by CI (.github/workflows/ci.yml "helm" job); runs locally with docker, kind, helm, kubectl.
#   ./scripts/helm-kind-smoke.sh            # builds images, creates cluster "shopkit"
#   SKIP_BUILD=1 KEEP_CLUSTER=1 ./scripts/helm-kind-smoke.sh
set -euo pipefail
cd "$(dirname "$0")/.."
CLUSTER="${KIND_CLUSTER:-shopkit}"
REG="ghcr.io/onelab-x/openify"
TAG="kind"
RELEASE="shop"
for tool in docker kind helm kubectl curl openssl; do
  command -v "$tool" >/dev/null || { echo "✗ $tool is required" >&2; exit 1; }
done

if [ -z "${SKIP_BUILD:-}" ]; then
  for svc in api worker admin storefront; do
    docker build -q -f "docker/$svc.Dockerfile" -t "$REG/$svc:$TAG" . >/dev/null
    echo "built $REG/$svc:$TAG"
  done
fi

kind get clusters | grep -qx "$CLUSTER" || kind create cluster --name "$CLUSTER" --wait 120s
for svc in api worker admin storefront; do kind load docker-image --name "$CLUSTER" "$REG/$svc:$TAG"; done

helm upgrade --install "$RELEASE" deploy/helm/shopkit --wait --timeout 10m \
  --set image.registry="$REG" --set image.tag="$TAG" --set image.pullPolicy=Never \
  --set publicUrl=http://localhost:8080 \
  --set secrets.masterKey="$(openssl rand -base64 32)" \
  --set secrets.sessionSecret="$(openssl rand -hex 32)" \
  --set secrets.revalidateSecret="$(openssl rand -hex 24)" \
  --set postgresql.auth.password="$(openssl rand -hex 16)" \
  --set api.autoscaling.enabled=true --set api.autoscaling.minReplicas=1 \
  --set storefront.autoscaling.enabled=true --set storefront.autoscaling.minReplicas=1 \
  --set worker.autoscaling.enabled=true

kubectl get pods -o wide
kubectl get hpa
FULL="$RELEASE-shopkit"
kubectl port-forward "svc/$FULL-api" 14000:4000 >/dev/null 2>&1 &
PF=$!
trap 'kill $PF 2>/dev/null || true; [ -n "${KEEP_CLUSTER:-}" ] || kind delete cluster --name "$CLUSTER"' EXIT
for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:14000/readyz >/dev/null 2>&1 && break; sleep 2; done
curl -fsS http://127.0.0.1:14000/readyz
curl -fsS http://127.0.0.1:14000/api/setup/status | grep -q '"required":true'
kubectl logs "deploy/$FULL-api" | grep -q "Shopkit setup token"
kubectl rollout status "deploy/$FULL-storefront" --timeout=120s
kubectl rollout status "deploy/$FULL-admin" --timeout=120s
kubectl rollout status "deploy/$FULL-worker" --timeout=120s
echo "✓ Helm chart deployed to kind: api ready, setup token issued, storefront/admin/worker rolled out"
