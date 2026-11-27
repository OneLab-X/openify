import { parse } from "csv-parse/sync";
import {
  and,
  collections,
  customerAddresses,
  customers,
  eq,
  importRefs,
  inArray,
  orderLines,
  orders,
  pages,
  products,
  productVariants,
  type Executor,
  type JobError,
  type MailingAddress,
} from "@shopkit/db";
import { z } from "zod";
import { saveCollection } from "../catalog/collections.js";
import { currencyDigits, importParsedProduct, toMinor, type ParsedProduct } from "../catalog/csv.js";
import { ensureCustomerForOrder } from "../commerce/customers.js";
import { savePage } from "../content/pages.js";
import type { Actor, CoreDeps } from "../deps.js";
import { AppError } from "../errors.js";
import { openJson, sealJson } from "../secrets.js";

// ── Import refs (idempotency) ───────────────────────────────────────────────
export async function findImportRef(db: Executor, storeId: string, source: string, kind: string, externalId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: importRefs.internalId })
    .from(importRefs)
    .where(and(eq(importRefs.storeId, storeId), eq(importRefs.source, source), eq(importRefs.kind, kind), eq(importRefs.externalId, externalId)));
  return row?.id ?? null;
}

export async function saveImportRef(db: Executor, storeId: string, source: string, kind: string, externalId: string, internalId: string): Promise<void> {
  await db
    .insert(importRefs)
    .values({ storeId, source, kind, externalId, internalId })
    .onConflictDoUpdate({ target: [importRefs.storeId, importRefs.source, importRefs.kind, importRefs.externalId], set: { internalId } });
}

// ── Historical orders (Shopify, PLS) ────────────────────────────────────────
export const historicalOrderInput = z.object({
  externalId: z.string().min(1),
  name: z.string().max(60).nullish(),
  email: z.string().max(254).nullish(),
  phone: z.string().max(40).nullish(),
  currency: z.string().length(3),
  placedAt: z.coerce.date(),
  lines: z
    .array(
      z.object({
        title: z.string().min(1).max(500),
        variantTitle: z.string().max(255).nullish(),
        sku: z.string().max(255).nullish(),
        quantity: z.number().int().min(1),
        unitPrice: z.number().int().min(0),
      }),
    )
    .min(1),
  subtotal: z.number().int().min(0).optional(),
  shippingTotal: z.number().int().min(0).default(0),
  discountTotal: z.number().int().min(0).default(0),
  taxTotal: z.number().int().min(0).default(0),
  total: z.number().int().min(0),
  amountRefunded: z.number().int().min(0).default(0),
  financialStatus: z.enum(["pending", "authorized", "paid", "partially_paid", "partially_refunded", "refunded", "voided"]),
  fulfillmentStatus: z.enum(["unfulfilled", "partially_fulfilled", "fulfilled", "returned"]).default("unfulfilled"),
  status: z.enum(["open", "closed", "cancelled"]).default("closed"),
  paymentProvider: z.string().max(60).nullish(),
  shippingAddress: z.record(z.string(), z.unknown()).nullish(),
  note: z.string().max(5000).nullish(),
  tags: z.array(z.string().max(255)).default([]),
  marketingConsent: z.boolean().default(false),
});
export type HistoricalOrderInput = z.input<typeof historicalOrderInput>;

/**
 * Inserts a past order as-is (no emails, no inventory movement, no webhooks): numbers and totals
 * come from the source system; lines link to variants by SKU when one matches. Idempotent per
 * (source, externalId): a second run returns the existing order.
 */
export async function importHistoricalOrder(deps: CoreDeps, storeId: string, source: string, input: HistoricalOrderInput): Promise<{ id: string; created: boolean }> {
  const d = historicalOrderInput.parse(input);
  return deps.db.transaction(async (tx) => {
    const existing = await findImportRef(tx, storeId, source, "order", d.externalId);
    if (existing) return { id: existing, created: false };
    const address = d.shippingAddress ? (d.shippingAddress as unknown as MailingAddress) : null;
    const customerId = d.email ? await ensureCustomerForOrder(tx, storeId, { email: d.email, phone: d.phone ?? null, currency: d.currency, marketingConsent: d.marketingConsent, address, at: d.placedAt }) : null;
    const skus = d.lines.map((l) => l.sku).filter((s): s is string => !!s);
    const variants = skus.length
      ? await tx.select({ id: productVariants.id, productId: productVariants.productId, sku: productVariants.sku }).from(productVariants).where(and(eq(productVariants.storeId, storeId), inArray(productVariants.sku, skus)))
      : [];
    const subtotal = d.subtotal ?? d.lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0);
    const paid = ["paid", "partially_refunded", "refunded", "partially_paid"].includes(d.financialStatus);
    const [order] = await tx
      .insert(orders)
      .values({
        storeId,
        name: d.name ?? null,
        customerId,
        email: d.email ?? null,
        phone: d.phone ?? null,
        currency: d.currency,
        subtotal,
        discountTotal: d.discountTotal,
        shippingTotal: d.shippingTotal,
        taxTotal: d.taxTotal,
        total: d.total,
        amountPaid: paid ? d.total : 0,
        amountRefunded: d.amountRefunded,
        shippingAddress: address,
        note: d.note ?? null,
        tags: [...new Set([...d.tags, `imported:${source}`])],
        attributes: { importSource: source, importId: d.externalId },
        status: d.status,
        financialStatus: d.financialStatus,
        fulfillmentStatus: d.fulfillmentStatus,
        paymentProvider: d.paymentProvider ?? null,
        sourceName: "admin",
        marketingConsent: d.marketingConsent,
        placedAt: d.placedAt,
        closedAt: d.status === "closed" ? d.placedAt : null,
        cancelledAt: d.status === "cancelled" ? d.placedAt : null,
        createdAt: d.placedAt,
      })
      .returning({ id: orders.id });
    await tx.insert(orderLines).values(
      d.lines.map((l, i) => {
        const v = l.sku ? variants.find((x) => x.sku === l.sku) : undefined;
        const fulfilled = d.fulfillmentStatus === "fulfilled" ? l.quantity : 0;
        return {
          storeId,
          orderId: order!.id,
          variantId: v?.id ?? null,
          productId: v?.productId ?? null,
          title: l.title,
          variantTitle: l.variantTitle ?? null,
          sku: l.sku ?? null,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          fulfilledQuantity: fulfilled,
          position: i,
        };
      }),
    );
    await saveImportRef(tx, storeId, source, "order", d.externalId, order!.id);
    return { id: order!.id, created: true };
  });
}

// ── Shopify (Admin REST API with an access token) ───────────────────────────
export const SHOPIFY_RESOURCES = ["products", "collections", "customers", "orders", "pages"] as const;
export type ShopifyResource = (typeof SHOPIFY_RESOURCES)[number];
const SHOPIFY_VERSION = "2024-10";

export const shopifyImportInput = z.object({
  /** `your-shop.myshopify.com`. */
  shopDomain: z.string().trim().toLowerCase(),
  /** Admin API access token from a custom app (read scopes for the chosen resources). */
  accessToken: z.string().trim().min(10).max(200),
  resources: z.array(z.enum(SHOPIFY_RESOURCES)).min(1).default([...SHOPIFY_RESOURCES]),
});

export const tokenAad = (storeId: string, jobId: string) => `${storeId}|job|${jobId}|token`;

/** Validates the shop and seals the token for the job row (never stored in clear). */
export function prepareShopifyJob(deps: CoreDeps, storeId: string, jobId: string, input: z.input<typeof shopifyImportInput>) {
  const d = shopifyImportInput.parse(input);
  const base = shopifyBaseUrl(deps, d.shopDomain);
  return { base, resources: d.resources, token: sealJson({ token: d.accessToken }, tokenAad(storeId, jobId), deps.keyring), filename: d.shopDomain };
}

function shopifyBaseUrl(deps: Pick<CoreDeps, "allowPrivateUrls">, domain: string): string {
  if (/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain)) return `https://${domain}`;
  // Test stacks point the importer at a local fake Shopify.
  if (deps.allowPrivateUrls && /^https?:\/\//.test(domain)) return domain.replace(/\/$/, "");
  throw new AppError("validation_failed", "Enter your shop's myshopify.com domain, e.g. my-shop.myshopify.com", [{ path: "shopDomain", message: "Use the myshopify.com domain" }]);
}

type Json = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" || typeof v === "bigint" ? String(v) : "");

/** GETs every page of a Shopify list endpoint (cursor pagination via the Link header). */
async function* shopifyPages(base: string, token: string, path: string, key: string): AsyncGenerator<Json[]> {
  let url: string | null = `${base}/admin/api/${SHOPIFY_VERSION}/${path}${path.includes("?") ? "&" : "?"}limit=250`;
  while (url) {
    let res: Response | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      res = await fetch(url, { headers: { "x-shopify-access-token": token, accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
      if (res.status !== 429) break;
      await new Promise((r) => setTimeout(r, Number(res!.headers.get("retry-after") ?? "2") * 1000));
    }
    if (!res!.ok) throw new Error(`Shopify ${path} answered ${res!.status}`);
    const body = (await res!.json()) as Json;
    yield (body[key] as Json[] | undefined) ?? [];
    const next = /<([^>]+)>;\s*rel="next"/.exec(res!.headers.get("link") ?? "");
    url = next ? next[1]! : null;
  }
}

/** Shopify product JSON → the CSV importer's parsed product (prices as strings in shop currency). */
export function mapShopifyProduct(p: Json, currency: string): ParsedProduct {
  const digits = currencyDigits(currency);
  const options = ((p.options as Json[] | undefined) ?? [])
    .map((o) => ({ name: str(o.name), values: ((o.values as string[] | undefined) ?? []).filter(Boolean) }))
    .filter((o) => !(o.name === "Title" && o.values.length === 1 && o.values[0] === "Default Title"));
  const images = ((p.images as Json[] | undefined) ?? []).map((img, i) => ({ src: str(img.src), alt: str(img.alt) || null, position: i, id: str(img.id) }));
  const variants = ((p.variants as Json[] | undefined) ?? []).map((v) => ({
    v,
    input: {
      options: options.map((_, i) => str(v[`option${i + 1}`])),
      price: toMinor(str(v.price) || "0", digits),
      compareAtPrice: v.compare_at_price ? toMinor(str(v.compare_at_price), digits) : null,
      sku: str(v.sku) || null,
      barcode: str(v.barcode) || null,
      weight: typeof v.grams === "number" ? v.grams / 1000 : null,
      weightUnit: "kg" as const,
      requiresShipping: v.requires_shipping !== false,
      taxable: v.taxable !== false,
      inventoryPolicy: v.inventory_policy === "continue" ? ("continue" as const) : ("deny" as const),
      tracked: v.inventory_management === "shopify",
    },
  }));
  const status = str(p.status);
  return {
    handle: str(p.handle),
    line: 0,
    input: {
      title: str(p.title),
      handle: str(p.handle),
      descriptionHtml: str(p.body_html),
      status: status === "active" ? "active" : status === "archived" ? "archived" : "draft",
      vendor: str(p.vendor) || null,
      productType: str(p.product_type) || null,
      tags: str(p.tags)
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
      options,
      variants: variants.map((x) => x.input),
    },
    images: images.map(({ src, alt, position }) => ({ src, alt, position })),
    variantImages: variants.map(({ v }) => images.find((i) => i.id && i.id === str(v.image_id))?.src ?? null),
    quantities: variants.map(({ v }) => (v.inventory_management === "shopify" && typeof v.inventory_quantity === "number" ? Math.max(0, v.inventory_quantity) : null)),
  };
}

const money = (v: unknown, digits: number) => (v == null || v === "" ? 0 : toMinor(str(v), digits));

interface ImportedAddress {
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  line1: string;
  line2: string | null;
  city: string;
  province: string | null;
  postalCode: string | null;
  country: string;
  phone: string | null;
}
function shopifyAddress(a: Json | null | undefined): ImportedAddress | null {
  if (!a) return null;
  return {
    firstName: str(a.first_name) || null,
    lastName: str(a.last_name) || null,
    company: str(a.company) || null,
    line1: str(a.address1),
    line2: str(a.address2) || null,
    city: str(a.city),
    province: str(a.province) || null,
    postalCode: str(a.zip) || null,
    country: str(a.country_code) || "US",
    phone: str(a.phone) || null,
  };
}

export function mapShopifyOrder(o: Json): HistoricalOrderInput {
  const currency = str(o.currency) || "USD";
  const digits = currencyDigits(currency);
  const financial = str(o.financial_status);
  const fulfillment = str(o.fulfillment_status);
  const refunded = ((o.refunds as Json[] | undefined) ?? []).flatMap((r) => (r.transactions as Json[] | undefined) ?? []).reduce((s, t) => s + money(t.amount, digits), 0);
  return {
    externalId: str(o.id),
    name: str(o.name) || null,
    email: str(o.email) || null,
    phone: str(o.phone) || null,
    currency,
    placedAt: str(o.created_at),
    lines: ((o.line_items as Json[] | undefined) ?? []).map((l) => ({
      title: str(l.title) || "Item",
      variantTitle: str(l.variant_title) || null,
      sku: str(l.sku) || null,
      quantity: Number(l.quantity) || 1,
      unitPrice: money(l.price, digits),
    })),
    subtotal: money(o.subtotal_price, digits),
    shippingTotal: ((o.shipping_lines as Json[] | undefined) ?? []).reduce((s, l) => s + money(l.price, digits), 0),
    discountTotal: money(o.total_discounts, digits),
    taxTotal: money(o.total_tax, digits),
    total: money(o.total_price, digits),
    amountRefunded: refunded,
    financialStatus: (["pending", "authorized", "paid", "partially_paid", "partially_refunded", "refunded", "voided"].includes(financial) ? financial : "pending") as HistoricalOrderInput["financialStatus"],
    fulfillmentStatus: fulfillment === "fulfilled" ? "fulfilled" : fulfillment === "partial" ? "partially_fulfilled" : "unfulfilled",
    status: o.cancelled_at ? "cancelled" : o.closed_at ? "closed" : "open",
    paymentProvider: ((o.payment_gateway_names as string[] | undefined) ?? [])[0] ?? null,
    shippingAddress: shopifyAddress(o.shipping_address as Json | null) as Record<string, unknown> | null,
    note: str(o.note) || null,
    tags: str(o.tags)
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
    marketingConsent: (o.buyer_accepts_marketing as boolean | undefined) ?? false,
  };
}

export interface ImportProgress {
  update(values: { processed?: number; total?: number; errorCount?: number; errors?: JobError[] }, force?: boolean): Promise<void>;
}

/** Runs a Shopify import job (worker). Each resource is idempotent: re-running updates/skips. */
export async function runShopifyImport(
  deps: CoreDeps,
  actor: Actor,
  job: { id: string; storeId: string; input: Record<string, unknown> },
  progress: ImportProgress,
  opts: { allowPrivateUrls?: boolean; currency: string },
): Promise<{ result: Record<string, unknown>; errors: JobError[] }> {
  const storeId = job.storeId;
  const base = str(job.input.base);
  const { token } = openJson<{ token: string }>(job.input.token as never, tokenAad(storeId, job.id), deps.keyring);
  const resources = (job.input.resources as ShopifyResource[] | undefined) ?? [...SHOPIFY_RESOURCES];
  const errors: JobError[] = [];
  const counts: Record<string, { created: number; updated: number; failed: number }> = {};
  let processed = 0;
  const tick = async () => progress.update({ processed: ++processed, errorCount: errors.length, errors: errors.slice(0, 1000) });
  const count = (k: string, what: "created" | "updated" | "failed") => {
    counts[k] ??= { created: 0, updated: 0, failed: 0 };
    counts[k][what]++;
  };
  const fail = (kind: string, ref: string, err: unknown) => {
    count(kind, "failed");
    errors.push({ ref: `${kind}:${ref}`, message: err instanceof Error ? err.message : String(err) });
  };
  const productIdsByShopify = new Map<string, string>();

  if (resources.includes("products")) {
    for await (const page of shopifyPages(base, token, "products.json", "products")) {
      for (const p of page) {
        try {
          const res = await importParsedProduct(deps, actor, storeId, mapShopifyProduct(p, opts.currency), { allowPrivateUrls: opts.allowPrivateUrls ?? false });
          const [row] = await deps.db.select({ id: products.id }).from(products).where(and(eq(products.storeId, storeId), eq(products.handle, str(p.handle))));
          if (row) {
            productIdsByShopify.set(str(p.id), row.id);
            await saveImportRef(deps.db, storeId, "shopify", "product", str(p.id), row.id);
          }
          count("products", res.created ? "created" : "updated");
          for (const m of res.imageErrors) errors.push({ ref: `product:${str(p.handle)}`, message: `Image skipped: ${m}` });
        } catch (err) {
          fail("products", str(p.handle), err);
        }
        await tick();
      }
    }
  }

  if (resources.includes("collections")) {
    for (const [path, key] of [["custom_collections.json", "custom_collections"], ["smart_collections.json", "smart_collections"]] as const) {
      for await (const page of shopifyPages(base, token, path, key)) {
        for (const c of page) {
          try {
            // Membership as a manual collection (Shopify smart rules don't map 1:1).
            const productIds: string[] = [];
            for await (const members of shopifyPages(base, token, `collections/${str(c.id)}/products.json`, "products")) {
              for (const m of members) {
                const id = productIdsByShopify.get(str(m.id)) ?? (await findImportRef(deps.db, storeId, "shopify", "product", str(m.id)));
                if (id) productIds.push(id);
              }
            }
            const existing = await findImportRef(deps.db, storeId, "shopify", "collection", str(c.id));
            const [byHandle] = existing ? [] : await deps.db.select({ id: collections.id }).from(collections).where(and(eq(collections.storeId, storeId), eq(collections.handle, str(c.handle))));
            const target = existing ?? byHandle?.id ?? null;
            const id = await deps.db.transaction((tx) =>
              saveCollection(tx, actor, storeId, target, { title: str(c.title), handle: str(c.handle), descriptionHtml: str(c.body_html), type: "manual", published: !!c.published_at, productIds }),
            );
            await saveImportRef(deps.db, storeId, "shopify", "collection", str(c.id), id);
            count("collections", target ? "updated" : "created");
          } catch (err) {
            fail("collections", str(c.handle), err);
          }
          await tick();
        }
      }
    }
  }

  if (resources.includes("customers")) {
    for await (const page of shopifyPages(base, token, "customers.json", "customers")) {
      for (const c of page) {
        try {
          const email = str(c.email).toLowerCase();
          if (!email) throw new Error("Customer has no email");
          const consent = (c.email_marketing_consent as Json | undefined)?.state === "subscribed";
          const [row] = await deps.db
            .insert(customers)
            .values({ storeId, email, firstName: str(c.first_name) || null, lastName: str(c.last_name) || null, phone: str(c.phone) || null, note: str(c.note) || null, marketingConsent: consent, marketingConsentAt: consent ? new Date() : null })
            .onConflictDoUpdate({ target: [customers.storeId, customers.email], set: { firstName: str(c.first_name) || null, lastName: str(c.last_name) || null } })
            .returning({ id: customers.id });
          const known = await findImportRef(deps.db, storeId, "shopify", "customer", str(c.id));
          if (!known) {
            const addr = shopifyAddress(c.default_address as Json | null);
            if (addr?.line1) await deps.db.insert(customerAddresses).values({ storeId, customerId: row!.id, isDefault: true, ...addr }).onConflictDoNothing();
            await saveImportRef(deps.db, storeId, "shopify", "customer", str(c.id), row!.id);
          }
          count("customers", known ? "updated" : "created");
        } catch (err) {
          fail("customers", str(c.id), err);
        }
        await tick();
      }
    }
  }

  if (resources.includes("orders")) {
    for await (const page of shopifyPages(base, token, "orders.json?status=any", "orders")) {
      for (const o of page) {
        try {
          const res = await importHistoricalOrder(deps, storeId, "shopify", mapShopifyOrder(o));
          count("orders", res.created ? "created" : "updated");
        } catch (err) {
          fail("orders", str(o.name || o.id), err);
        }
        await tick();
      }
    }
  }

  if (resources.includes("pages")) {
    for await (const page of shopifyPages(base, token, "pages.json", "pages")) {
      for (const p of page) {
        try {
          const existing = await findImportRef(deps.db, storeId, "shopify", "page", str(p.id));
          const [byHandle] = existing ? [] : await deps.db.select({ id: pages.id }).from(pages).where(and(eq(pages.storeId, storeId), eq(pages.handle, str(p.handle))));
          const target = existing ?? byHandle?.id;
          const saved = await savePage(deps, actor, storeId, { title: str(p.title), handle: str(p.handle), bodyHtml: str(p.body_html), published: !!p.published_at }, target);
          await saveImportRef(deps.db, storeId, "shopify", "page", str(p.id), saved.id);
          count("pages", target ? "updated" : "created");
        } catch (err) {
          fail("pages", str(p.handle), err);
        }
        await tick();
      }
    }
  }

  await progress.update({ processed, total: processed, errorCount: errors.length, errors: errors.slice(0, 1000) }, true);
  return { result: { ...counts, total: processed }, errors };
}

// ── WooCommerce product CSV ─────────────────────────────────────────────────
const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 200);

/**
 * WooCommerce's built-in product export (Products → Export → CSV). Simple products become one
 * variant; variable products take their "variation" rows (Parent = id:<ID> or the parent SKU).
 */
export function parseWooCommerceCsv(data: Buffer | string, currency: string): { products: ParsedProduct[]; errors: JobError[] } {
  const rows = parse<Record<string, string>>(data, { columns: true, bom: true, skip_empty_lines: true, relax_column_count: true });
  if (rows.length && !("Type" in rows[0]!) && !("Name" in rows[0]!)) throw new AppError("validation_failed", "This is not a WooCommerce product export (missing Type/Name columns)");
  const digits = currencyDigits(currency);
  const errors: JobError[] = [];
  const parents = rows.map((r, i) => ({ r, line: i + 2 })).filter(({ r }) => /simple|variable/i.test(r.Type ?? ""));
  const variations = rows.map((r, i) => ({ r, line: i + 2 })).filter(({ r }) => /variation/i.test(r.Type ?? ""));
  const attrs = (r: Record<string, string>) => {
    const out: { name: string; value: string }[] = [];
    for (let n = 1; n <= 3; n++) {
      const name = r[`Attribute ${n} name`]?.trim();
      const value = r[`Attribute ${n} value(s)`]?.trim();
      if (name && value) out.push({ name, value });
    }
    return out;
  };
  const price = (r: Record<string, string>) => {
    const regular = r["Regular price"]?.trim();
    const sale = r["Sale price"]?.trim();
    const p = sale || regular || "0";
    return { price: toMinor(p, digits), compareAtPrice: sale && regular ? toMinor(regular, digits) : null };
  };
  const images = (r: Record<string, string>) =>
    (r.Images ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((src, position) => ({ src, alt: null, position }));
  const stock = (r: Record<string, string>) => (r.Stock && /^\d+$/.test(r.Stock.trim()) ? Number(r.Stock.trim()) : null);

  const out: ParsedProduct[] = [];
  for (const { r, line } of parents) {
    try {
      const handle = slug(r.Name ?? "") || slug(r.SKU ?? "");
      if (!handle) throw new Error("Product has no name");
      const base = {
        title: r.Name!.trim(),
        handle,
        descriptionHtml: r.Description || r["Short description"] || "",
        status: r.Published === "1" ? ("active" as const) : ("draft" as const),
        tags: [...(r.Tags ?? "").split(","), ...(r.Categories ?? "").split(",").map((c) => c.split(">").pop() ?? "")].map((t) => t.trim()).filter(Boolean),
      };
      const imgs = images(r);
      if (/variable/i.test(r.Type ?? "")) {
        const kids = variations.filter(({ r: v }) => v.Parent === `id:${r.ID}` || (!!r.SKU && v.Parent === r.SKU));
        if (kids.length === 0) throw new Error("Variable product has no variations");
        const names = [...new Set(kids.flatMap(({ r: v }) => attrs(v).map((a) => a.name)))].slice(0, 3);
        const options = names.map((name) => ({ name, values: [...new Set(kids.map(({ r: v }) => attrs(v).find((a) => a.name === name)?.value ?? "Any"))] }));
        const kidImages = kids.map(({ r: v }) => images(v)[0]?.src ?? null);
        out.push({
          handle,
          line,
          input: {
            ...base,
            options,
            variants: kids.map(({ r: v }) => ({ options: names.map((n) => attrs(v).find((a) => a.name === n)?.value ?? "Any"), ...price(v), sku: v.SKU?.trim() || null, tracked: stock(v) !== null })),
          },
          images: [...imgs, ...kidImages.filter((s): s is string => !!s && !imgs.some((i) => i.src === s)).map((src, k) => ({ src, alt: null, position: imgs.length + k }))],
          variantImages: kidImages,
          quantities: kids.map(({ r: v }) => stock(v)),
        });
      } else {
        out.push({
          handle,
          line,
          input: { ...base, options: [], variants: [{ options: [], ...price(r), sku: r.SKU?.trim() || null, tracked: stock(r) !== null }] },
          images: imgs,
          variantImages: [null],
          quantities: [stock(r)],
        });
      }
    } catch (err) {
      errors.push({ line, ref: r.Name ?? r.SKU ?? "", message: err instanceof Error ? err.message : String(err) });
    }
  }
  return { products: out, errors };
}
