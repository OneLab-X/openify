import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { collections, customers, eq, jobsLog, orderLines, orders, pages, products } from "@shopkit/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getJob, importHistoricalOrder, parseWooCommerceCsv, runJob, startShopifyImport, startWooCommerceImport } from "../src/index.js";
import { makeStore } from "./catalog-fixtures.js";
import { makeDeps, type TestDeps } from "./harness.js";

const owner = { type: "system" as const };
let deps: TestDeps;
let storeId: string;
let server: Server;
let base: string;
const seenTokens: string[] = [];

/** Minimal fake of the Shopify Admin REST API (two product pages to exercise Link pagination). */
const FIXTURES: Record<string, (url: URL) => { body: unknown; next?: string }> = {
  "/admin/api/2024-10/products.json": (u) =>
    u.searchParams.get("page_info") === "p2"
      ? { body: { products: [{ id: 2, title: "Dupatta", handle: "dupatta", status: "draft", body_html: "", options: [{ name: "Title", values: ["Default Title"] }], variants: [{ id: 21, price: "499.00", sku: "DUP-1", option1: "Default Title" }], images: [] }] } }
      : {
          body: {
            products: [
              {
                id: 1,
                title: "Kurta",
                handle: "kurta",
                status: "active",
                body_html: "<p>Cotton</p>",
                vendor: "PLS",
                tags: "summer, cotton",
                options: [{ name: "Size", values: ["S", "M"] }],
                variants: [
                  { id: 11, price: "1299.50", compare_at_price: "1499.00", sku: "KUR-S", option1: "S", inventory_management: "shopify", inventory_quantity: 3 },
                  { id: 12, price: "1299.50", sku: "KUR-M", option1: "M", inventory_management: "shopify", inventory_quantity: 0 },
                ],
                images: [],
              },
            ],
          },
          next: "p2",
        },
  "/admin/api/2024-10/custom_collections.json": () => ({ body: { custom_collections: [{ id: 100, title: "Summer", handle: "summer", body_html: "", published_at: "2024-01-01" }] } }),
  "/admin/api/2024-10/smart_collections.json": () => ({ body: { smart_collections: [] } }),
  "/admin/api/2024-10/collections/100/products.json": () => ({ body: { products: [{ id: 1 }, { id: 2 }] } }),
  "/admin/api/2024-10/customers.json": () => ({ body: { customers: [{ id: 500, email: "Buyer@Example.com", first_name: "Bina", last_name: "R", default_address: { address1: "1 MG Road", city: "Bengaluru", country_code: "IN", zip: "560001" } }] } }),
  "/admin/api/2024-10/orders.json": () => ({
    body: {
      orders: [
        {
          id: 900,
          name: "#1001",
          email: "buyer@example.com",
          currency: "INR",
          created_at: "2024-05-01T10:00:00Z",
          financial_status: "paid",
          fulfillment_status: "fulfilled",
          closed_at: "2024-05-03T10:00:00Z",
          subtotal_price: "2599.00",
          total_price: "2599.00",
          total_tax: "0.00",
          total_discounts: "0.00",
          line_items: [{ title: "Kurta", variant_title: "S", sku: "KUR-S", quantity: 2, price: "1299.50" }],
          shipping_lines: [],
        },
      ],
    },
  }),
  "/admin/api/2024-10/pages.json": () => ({ body: { pages: [{ id: 700, title: "About", handle: "about", body_html: "<p>Hi</p><script>x</script>", published_at: "2024-01-01" }] } }),
};

beforeAll(async () => {
  deps = await makeDeps();
  deps.allowPrivateUrls = true;
  server = createServer((req, res) => {
    seenTokens.push(String(req.headers["x-shopify-access-token"]));
    const url = new URL(req.url!, "http://x");
    const fx = FIXTURES[url.pathname];
    if (!fx) return res.writeHead(404).end("{}");
    const { body, next } = fx(url);
    res.writeHead(200, { "content-type": "application/json", ...(next ? { link: `<${base}${url.pathname}?limit=250&page_info=${next}>; rel="next"` } : {}) }).end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.close();
  await deps.close();
});
beforeEach(async () => {
  await deps.reset();
  storeId = await makeStore(deps);
});

describe("importers", () => {
  it("imports a Shopify store through the Admin API, idempotently, without keeping the token", async () => {
    await expect(startShopifyImport(deps, owner, storeId, { shopDomain: "evil.example.com", accessToken: "shpat_0123456789" })).rejects.toThrow();
    const job = await startShopifyImport(deps, owner, storeId, { shopDomain: base, accessToken: "shpat_0123456789abcdef" });
    const [row] = await deps.db.select().from(jobsLog).where(eq(jobsLog.id, job.id));
    expect(JSON.stringify(row!.input)).not.toContain("shpat_0123456789abcdef");

    expect(await runJob(deps, job.id, { allowPrivateUrls: true })).toMatchObject({ status: "completed" });
    expect(seenTokens.every((t) => t === "shpat_0123456789abcdef")).toBe(true);
    const done = await getJob(deps, storeId, job.id);
    expect(done.input.token).toBeNull();
    expect(done.result).toMatchObject({ products: { created: 2 }, collections: { created: 1 }, customers: { created: 1 }, orders: { created: 1 }, pages: { created: 1 } });

    const all = await deps.db.select().from(products).where(eq(products.storeId, storeId));
    expect(all.map((p) => p.handle).sort()).toEqual(["dupatta", "kurta"]);
    const [order] = await deps.db.select().from(orders);
    expect(order).toMatchObject({ name: "#1001", total: 259_900, financialStatus: "paid", fulfillmentStatus: "fulfilled", status: "closed" });
    const [line] = await deps.db.select().from(orderLines);
    expect(line).toMatchObject({ sku: "KUR-S", quantity: 2, unitPrice: 129_950 });
    expect(line!.variantId).toBeTruthy();
    expect((await deps.db.select().from(customers)).map((c) => c.email)).toEqual(["buyer@example.com"]);
    expect((await deps.db.select().from(collections)).map((c) => c.handle)).toEqual(["summer"]);
    expect((await deps.db.select().from(pages))[0]!.bodyHtml).not.toContain("<script");

    // Second run: nothing duplicated.
    const again = await startShopifyImport(deps, owner, storeId, { shopDomain: base, accessToken: "shpat_0123456789abcdef" });
    await runJob(deps, again.id, { allowPrivateUrls: true });
    expect(await deps.db.$count(orders)).toBe(1);
    expect(await deps.db.$count(products)).toBe(2);
    expect(await deps.db.$count(collections)).toBe(1);
    expect(await deps.db.$count(pages)).toBe(1);
  });

  it("parses a WooCommerce export with simple and variable products and imports it as a job", async () => {
    const csv = [
      "ID,Type,SKU,Name,Published,Description,Regular price,Sale price,Categories,Tags,Images,Stock,Parent,Attribute 1 name,Attribute 1 value(s)",
      '10,simple,MUG-1,Clay Mug,1,<p>Mug</p>,350,299,Home > Kitchen,handmade,,12,,,',
      '20,variable,TEE,Block Tee,1,,,,Apparel,,,,,Size,"S, M"',
      "21,variation,TEE-S,Block Tee - S,1,,800,,,,,5,id:20,Size,S",
      "22,variation,TEE-M,Block Tee - M,1,,850,,,,,,id:20,Size,M",
      "30,variable,ORPHAN,Orphan,1,,,,,,,,,,",
    ].join("\n");
    const parsed = parseWooCommerceCsv(csv, "INR");
    expect(parsed.errors).toHaveLength(1);
    const [mug, tee] = parsed.products;
    expect(mug!.input).toMatchObject({ title: "Clay Mug", status: "active", tags: ["handmade", "Kitchen"], variants: [{ price: 29_900, compareAtPrice: 35_000, sku: "MUG-1" }] });
    expect(tee!.input.options).toEqual([{ name: "Size", values: ["S", "M"] }]);
    expect(tee!.quantities).toEqual([5, null]);

    const job = await startWooCommerceImport(deps, owner, storeId, { filename: "woo.csv", data: Buffer.from(csv) });
    expect(await runJob(deps, job.id)).toMatchObject({ status: "completed", errors: 1 });
    expect(await deps.db.$count(products)).toBe(2);
    await expect(startWooCommerceImport(deps, owner, storeId, { filename: "x.csv", data: Buffer.from("Handle,Title\nx,y") })).rejects.toThrow(/WooCommerce/);
  });

  it("historical orders are idempotent per source id", async () => {
    const input = { externalId: "PLS-240501-ABCD", email: "a@b.co", currency: "INR", placedAt: "2024-05-01", lines: [{ title: "Print", quantity: 1, unitPrice: 50_000 }], total: 50_000, financialStatus: "paid" as const };
    const a = await importHistoricalOrder(deps, storeId, "pls", input);
    const b = await importHistoricalOrder(deps, storeId, "pls", input);
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });
  });
});
