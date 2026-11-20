# Kubernetes (Helm)

Chart: `deploy/helm/shopkit` (also attached to each GitHub release).

```bash
helm install shop deploy/helm/shopkit \
  --set publicUrl=https://shop.example.com \
  --set image.tag=0.6.0 \
  --set secrets.masterKey="$(openssl rand -base64 32)" \
  --set secrets.sessionSecret="$(openssl rand -hex 32)" \
  --set secrets.revalidateSecret="$(openssl rand -hex 24)" \
  --set postgresql.auth.password="$(openssl rand -hex 16)" \
  --set ingress.enabled=true --set ingress.host=shop.example.com
kubectl logs deploy/shop-shopkit-api | grep "setup token"
```

- api, storefront and worker have **HorizontalPodAutoscalers** (`<service>.autoscaling.enabled=true`, CPU target).
- Migrations run in the api pod's init container (serialised by an advisory lock).
- Probes: api `/readyz` + `/healthz`, worker `:4100/readyz` + `/healthz`.
- Bundled single-node Postgres and Redis are for small shops and testing; set `postgresql.enabled=false` +
  `externalDatabase.url` and `redis.enabled=false` + `externalRedis.url` for managed services.
- Keep secrets in your own Secret with `secrets.existingSecret` and **back up `SHOPKIT_MASTER_KEY`**.
- With more than one api/worker replica use S3-type media storage or a ReadWriteMany volume.

CI deploys the chart to a kind cluster on every pull request (`scripts/helm-kind-smoke.sh`).
