# Apps

An app is an npm package that extends Shopkit without core changes. It can add **providers** (payments,
storage, email, analytics, shipping), **admin pages** (iframes with a signed session token), **routes**,
**storefront sections** and **webhook handlers**. Example: [`examples/apps/demo-pay`](../examples/apps/demo-pay/index.js).

## Package layout

```json
{
  "name": "shopkit-app-demo-pay",
  "version": "1.0.0",
  "type": "module",
  "main": "index.js",
  "shopkit": {
    "id": "demo-pay",
    "name": "Demo Pay",
    "permissions": ["orders:read", "provides:payment", "provides:admin_pages", "provides:storefront_sections", "provides:webhooks"]
  }
}
```

```js
export default function app(sdk) {          // sdk = { z, ProviderError, WebhookSignatureError, hmacHex, safeEqual }
  return {
    providers: [/* ProviderDefinition, ids must start with the app id */],
    adminPages: [{ slug: "orders", title: "Demo Pay", render: async (ctx) => "<html>…</html>" }],
    routes: [{ method: "GET", path: "/pay", public: true, handler: (req, ctx) => ({ body: "<html>…</html>" }) }],
    storefrontSections: [{ type: "badge", name: "Badge", render: (settings) => "<p>…</p>" }],
    webhooks: { "orders/paid": async (payload, ctx) => { /* … */ } },
  };
}
```

Types: `@shopkit/app-sdk` (`defineApp`, `AppDefinition`, `verifySessionToken`, `verifyWebhookSignature`).

## Permissions

| Permission | Allows |
|---|---|
| Admin API scopes (`orders:read`, …) | `ctx.admin.request(...)` calls with the app's own key |
| `provides:<kind>` | Registering providers of that kind |
| `provides:admin_pages` / `provides:storefront_sections` / `provides:webhooks` | Those extension points |

The owner approves **all** requested permissions at install in **Settings → Apps**. Shopkit then creates the
app's API key, its app secret and webhook subscriptions (`app://<id>`, delivered in-process with the normal retries
and log). Uninstalling revokes the key, removes the subscriptions and switches its providers off.

## Admin pages and session tokens

Pages appear under **Apps** in the admin sidebar. Shopkit issues a 5-minute HS256 JWT signed with the app secret
(`iss` shop URL, `aud` app id, `sub` staff id, `store`, `perms`). In-process pages (`render`) receive the verified
claims; external pages (`url`) get `?shopkit_session=<token>` and verify it with the app secret shown at install.

## Installing

```bash
pnpm shopkit apps:add ./path/to/app      # copies into SHOPKIT_APPS_DIR (default /data/apps)
docker compose restart api worker
```

Then **Settings → Apps → Install**. Apps run inside the api and worker processes: install only code you trust
(see [SECURITY](https://github.com/OneLab-X/openify/blob/main/SECURITY.md)).
