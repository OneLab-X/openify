# Admin API & webhooks

Reference: **`https://<domain>/api/docs`** (OpenAPI 3.1, also at `/api/openapi.json`). It documents the Admin
API under `/api/admin/v1` and the Storefront API under `/api/storefront`.

## API keys

Create keys in **Settings → API & webhooks**. A key:

- looks like `shpk_<prefix>_<secret>` and is shown **once**; Shopkit keeps only its SHA-256;
- has **scopes** — the same permission strings as staff roles (`products:read`, `orders:write`, …). You can only
  grant scopes you hold, and a key loses scopes if its creator is demoted or disabled;
- has an optional **expiry** and its own **rate limit** (requests per minute; 429 with `retry-after` when exceeded);
- records when and from which IP it was last used; revoking takes effect immediately.

```bash
curl -H "Authorization: Bearer $SHOPKIT_KEY" https://shop.example.com/api/admin/v1/products?limit=10
```

Keys work only on `/api/admin/v1/*` and need no CSRF token. Actions taken with a key are audited as the key.
Keys cannot manage keys, staff, security settings or apps.

### Versioning

`/api/admin/v1` is the stable public surface. Breaking changes ship as a new version (`/v2`) with `/v1` kept for
at least one minor release cycle, and are listed in [UPGRADING](./UPGRADING.md).

## Outgoing webhooks

Subscribe a URL to topics in **Settings → API & webhooks**:

`orders/create`, `orders/paid`, `orders/cancelled`, `orders/fulfilled`, `refunds/create`, `products/create`,
`products/update`, `products/delete`, `collections/create`, `collections/update`, `collections/delete`,
`customers/create`, `app/uninstalled`.

Each delivery is a `POST` with a JSON body `{ id, topic, createdAt, <resource> }` and headers:

| Header | Meaning |
|---|---|
| `X-Shopkit-Topic` | e.g. `orders/paid` |
| `X-Shopkit-Event-Id` | Stable per event — **dedupe on this** (replays reuse it) |
| `X-Shopkit-Delivery-Id` | Unique per attempt series |
| `X-Shopkit-Signature` | `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` |
| `X-Shopkit-Replay` | `true` for manual replays |

Verify the signature on the **raw body** and reject timestamps older than 5 minutes:

```js
import { createHmac, timingSafeEqual } from "node:crypto";
export function verify(secret, rawBody, header) {
  const { t, v1 } = Object.fromEntries(header.split(",").map((p) => p.split("=", 2)));
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(v1 ?? "", "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

Answer with any 2xx within 10 seconds. Otherwise Shopkit retries with exponential backoff (12 attempts over
about 6 hours). A webhook whose deliveries fail after every retry **5 times in a row** is turned off and the
staff are emailed. Fix the receiver, re-enable it, then **Replay failed** (or replay single deliveries) from the
delivery log; payloads are the snapshot taken when the event happened.
