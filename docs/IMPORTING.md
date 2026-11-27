# Importing

## From Shopify

**Settings → Imports → Import from Shopify.** Create a custom app in Shopify with read scopes for products,
customers, orders and online store pages, then paste its Admin API access token and your `*.myshopify.com`
domain. The background job imports products (variants, images, stock), collections (as manual collections),
customers (with default address), orders (as historical orders: no emails, stock moves or webhooks) and pages.
The token is encrypted and deleted when the job ends. Re-running updates what it created (matched through
`import_refs`), so you can import again right before switching DNS.

## From WooCommerce

**Settings → Imports → Import from WooCommerce**: upload the CSV from WooCommerce → Products → Export. Simple and
variable products (with their variations, attributes, stock and image URLs) are imported; categories and tags
become product tags.

## From PrettyLittleStore (PLS)

`scripts/migrate-pls.mjs` moves a PLS shop through the Admin API:

```bash
mongoexport --uri "$MONGODB_URI" --collection orders --jsonArray --out orders.json
SHOPKIT_URL=https://shop.example.com SHOPKIT_API_KEY=shpk_… \
APPS_SCRIPT_URL=https://script.google.com/macros/s/…/exec \
node scripts/migrate-pls.mjs --orders orders.json --dry-run     # then without --dry-run
```

The key needs `products:read`, `products:write`, `orders:write`. Categories become collections, artists become
the product vendor plus an `artist-<id>` collection, Drive images are downloaded into your storage provider, and
orders keep their PLS ids. Safe to run again.
