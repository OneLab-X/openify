#!/usr/bin/env node
/**
 * PrettyLittleStore → Shopkit migration (Phase 6 item 11). Pattern: PLS scripts/import-orders.mjs.
 *
 *   SHOPKIT_URL=https://shop.example.com SHOPKIT_API_KEY=shpk_… \
 *   APPS_SCRIPT_URL=https://script.google.com/macros/s/…/exec \
 *   node scripts/migrate-pls.mjs [--orders orders.json] [--dry-run] [--skip-images]
 *
 * What it moves, through the public Admin API (/api/admin/v1):
 *   - categories (Sheet) → manual collections, handle = category id
 *   - artists (Sheet)    → product vendor + one manual collection per artist ("artist-<id>")
 *   - products (Sheet)   → products (handle and SKU = PLS product id, price in paise, stock)
 *   - images (Drive)     → media, downloaded by the API from Drive's direct-download link
 *   - orders (MongoDB)   → past orders as-is (no emails, stock or webhooks), from a mongoexport file:
 *                          mongoexport --uri "$MONGODB_URI" --collection orders --jsonArray --out orders.json
 *
 * Safe to run again: products and collections are matched by handle and updated, images are
 * de-duplicated by URL, orders by their PLS Order ID. `--dry-run` reads everything and prints the
 * plan without writing. The API key needs: products:read, products:write, orders:write.
 *
 * Sheet access: the admin username/password (asked for, or ADMIN_USERNAME / ADMIN_PASSWORD) unlock
 * the listProducts/listArtists/listCategories actions (inactive items included); without them the
 * public `?action=products` feed is used (active products only, no artist details).
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const SKIP_IMAGES = args.includes("--skip-images");
const ordersFile = args.includes("--orders") ? args[args.indexOf("--orders") + 1] : null;
const SHOPKIT = (process.env.SHOPKIT_URL ?? "").replace(/\/$/, "");
const KEY = process.env.SHOPKIT_API_KEY ?? "";
const SHEET = process.env.APPS_SCRIPT_URL ?? "";

const log = (...a) => console.log(...a);
const fail = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

// ── Helpers ─────────────────────────────────────────────────────────────────
async function ask(question, { hidden = false } = {}) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) rl._writeToOutput = (text) => text.includes(question) && rl.output.write(text);
  const answer = await rl.question(question);
  if (hidden) process.stdout.write("\n");
  rl.close();
  return answer.trim();
}

async function shopkit(method, path, body) {
  const res = await fetch(`${SHOPKIT}/api/admin/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${KEY}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (res.status === 429) {
    await new Promise((r) => setTimeout(r, Number(res.headers.get("retry-after") ?? "5") * 1000));
    return shopkit(method, path, body);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function appsScript(body) {
  const res = await fetch(SHEET, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Apps Script sent an unexpected reply (${res.status}).`);
  }
}

const text = (v) => (v == null ? "" : String(v)).trim();
const paise = (rupees) => Math.round(Number(rupees) * 100);
const slug = (s) =>
  text(s)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 200);
const escapeHtml = (s) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
/** PLS descriptions are plain text or simple HTML; plain text becomes paragraphs. */
const toHtml = (s) =>
  /<\w+[^>]*>/.test(s)
    ? s
    : s
        .split(/\n{2,}/)
        .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
        .join("");

/** Drive "view"/"open" links → a direct download URL the API can fetch. */
export function driveDownloadUrl(url) {
  const u = text(url);
  const id = /\/d\/([\w-]{10,})/.exec(u)?.[1] ?? /[?&]id=([\w-]{10,})/.exec(u)?.[1];
  return id ? `https://drive.google.com/uc?export=download&id=${id}` : u;
}

/** mongoexport output: a JSON array or JSON lines, with extended JSON ({"$date": …}, {"$numberInt": …}). */
function readMongoExport(file) {
  const raw = readFileSync(file, "utf8").trim();
  const docs = raw.startsWith("[")
    ? JSON.parse(raw)
    : raw
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
  const plain = (v) => {
    if (Array.isArray(v)) return v.map(plain);
    if (v && typeof v === "object") {
      if ("$date" in v) return new Date(typeof v.$date === "object" ? Number(v.$date.$numberLong) : v.$date);
      for (const k of ["$numberInt", "$numberLong", "$numberDouble", "$numberDecimal"])
        if (k in v) return Number(v[k]);
      if ("$oid" in v) return v.$oid;
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
    }
    return v;
  };
  return docs.map(plain);
}

/** PLS order document → Shopkit historical order. */
export function mapOrder(d) {
  const quantity = Math.max(1, Number(d.quantity) || 1);
  const total = d.amount == null ? 0 : paise(d.amount);
  const refunded = paise(d.refunded ?? 0);
  const payment = text(d.payment);
  const financialStatus =
    payment === "paid"
      ? "paid"
      : payment === "refunded"
        ? "refunded"
        : payment === "partially_refunded" || payment === "refund_pending"
          ? "partially_refunded"
          : payment === "failed"
            ? "voided"
            : "pending";
  const status = text(d.status);
  const fulfillmentStatus =
    status === "returned"
      ? "returned"
      : status === "shipped" || status === "delivered"
        ? "fulfilled"
        : "unfulfilled";
  const delivery = d.delivery && typeof d.delivery === "object" ? d.delivery : null;
  const note = [
    text(d.notes),
    delivery ? `Delivery: ${JSON.stringify(delivery)}` : "",
    payment ? `Payment: ${payment}` : "",
    text(d.razorpayPaymentId) ? `Razorpay payment ${text(d.razorpayPaymentId)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const [firstName, ...last] = text(d.name).split(/\s+/);
  return {
    source: "pls",
    externalId: text(d._id),
    name: text(d._id),
    email: text(d.email) || null,
    phone: text(d.mobile) || null,
    currency: "INR",
    placedAt: (d.createdAt instanceof Date ? d.createdAt : new Date(d.createdAt ?? Date.now())).toISOString(),
    lines: [
      {
        title: text(d.product) || "Item",
        sku: text(d.productId) || null,
        quantity,
        unitPrice: Math.round(total / quantity),
      },
    ],
    total,
    amountRefunded: Math.min(refunded, total),
    financialStatus,
    fulfillmentStatus,
    status: status === "delivered" || status === "returned" ? "closed" : "open",
    paymentProvider: text(d.razorpayOrderId) ? "razorpay" : null,
    shippingAddress: text(d.address)
      ? {
          firstName: firstName || null,
          lastName: last.join(" ") || null,
          line1: text(d.address),
          city: "",
          postalCode: text(d.pincode) || null,
          country: "IN",
          phone: text(d.mobile) || null,
        }
      : null,
    note: note || null,
    tags: [text(d.category)].filter(Boolean),
  };
}

// ── Sheet: products, artists, categories ────────────────────────────────────
async function readSheet() {
  let username = process.env.ADMIN_USERNAME ?? "";
  let password = process.env.ADMIN_PASSWORD ?? "";
  if (!username && process.stdin.isTTY) username = await ask("PLS admin username (blank = public feed): ");
  if (username && !password) password = await ask("PLS admin password: ", { hidden: true });
  if (username) {
    const login = await appsScript({ action: "login", username, password });
    if (!login.ok) throw new Error(login.error ?? "Login failed");
    const token = login.token;
    const [p, a, c] = await Promise.all([
      appsScript({ action: "listProducts", token }),
      appsScript({ action: "listArtists", token }),
      appsScript({ action: "listCategories", token }),
    ]);
    if (!p.ok) throw new Error(p.error ?? "listProducts failed");
    return {
      products: p.products.map((x) => ({
        ...x,
        images: (x.images ?? []).map((i) => (typeof i === "string" ? i : i.url)),
      })),
      artists: a.ok ? a.artists : [],
      categories: c.ok ? c.categories : [],
    };
  }
  const res = await fetch(`${SHEET}?action=products`);
  const data = await res.json();
  if (!data.ok) throw new Error(data.error ?? "Feed failed");
  return {
    products: data.products.map((x) => ({ ...x, active: true })),
    artists: [],
    categories: data.categories ?? [],
  };
}

async function upsert(resource, handle, body) {
  const found = await shopkit("GET", `/lookup/${resource}/${encodeURIComponent(handle)}`);
  if (DRY_RUN) return { id: found.data?.id ?? `dry-${handle}`, created: found.status !== 200 };
  if (found.status === 200 && resource === "products") {
    // Keep the existing variant (orders link to it); stock follows the sheet until cut-over.
    const current = await shopkit("GET", `/products/${found.data.id}`);
    const variantId = current.data?.variants?.[0]?.id;
    if (variantId)
      body = { ...body, variants: body.variants.map((v, i) => (i === 0 ? { ...v, id: variantId } : v)) };
  }
  const res =
    found.status === 200
      ? await shopkit("PUT", `/${resource}/${found.data.id}`, body)
      : await shopkit("POST", `/${resource}`, body);
  if (res.status !== 200)
    throw new Error(`${resource} ${handle}: ${res.status} ${JSON.stringify(res.data).slice(0, 300)}`);
  return { id: res.data.id, created: found.status !== 200 };
}

async function migrateCatalog(stats) {
  const { products, artists, categories } = await readSheet();
  log(`sheet: ${products.length} products, ${artists.length} artists, ${categories.length} categories`);
  const artistById = new Map(artists.map((a) => [String(a.id), a]));
  const byCategory = new Map();
  const byArtist = new Map();

  for (const p of products) {
    const handle = slug(p.id || p.name);
    try {
      const mediaIds = [];
      if (!SKIP_IMAGES && !DRY_RUN) {
        for (const url of p.images ?? []) {
          const m = await shopkit("POST", "/media/import-url", {
            url: driveDownloadUrl(url),
            alt: text(p.name),
          });
          if (m.status === 200) mediaIds.push(m.data.id);
          else
            stats.errors.push(
              `image ${url} (${handle}): ${m.status} ${JSON.stringify(m.data).slice(0, 200)}`,
            );
        }
      }
      const artist = artistById.get(String(p.artistId));
      const body = {
        title: text(p.name),
        handle,
        descriptionHtml: toHtml(text(p.description)),
        status: p.active === false ? "draft" : "active",
        vendor: artist ? text(artist.name) : null,
        tags: [text(p.category)].filter(Boolean),
        ...(mediaIds.length || DRY_RUN || SKIP_IMAGES ? { mediaIds } : {}),
        variants: [
          {
            options: [],
            price: typeof p.price === "number" ? paise(p.price) : 0,
            sku: text(p.id) || null,
            tracked: true,
            inventory: [{ available: Math.max(0, Number(p.quantity) || 0) }],
          },
        ],
      };
      if (SKIP_IMAGES) delete body.mediaIds;
      const res = await upsert("products", handle, body);
      stats.products[res.created ? "created" : "updated"]++;
      if (p.category)
        (byCategory.get(p.category) ?? byCategory.set(p.category, []).get(p.category)).push(res.id);
      if (artist) (byArtist.get(artist.id) ?? byArtist.set(artist.id, []).get(artist.id)).push(res.id);
    } catch (e) {
      stats.errors.push(`product ${handle}: ${e.message}`);
    }
  }

  const categoryNames = new Map(categories.map((c) => [c.id, c]));
  for (const [id, productIds] of byCategory) {
    const c = categoryNames.get(id);
    try {
      const res = await upsert("collections", slug(id), {
        title: text(c?.name) || id,
        handle: slug(id),
        type: "manual",
        published: c?.active !== false,
        productIds,
      });
      stats.collections[res.created ? "created" : "updated"]++;
    } catch (e) {
      stats.errors.push(`category ${id}: ${e.message}`);
    }
  }
  for (const [id, productIds] of byArtist) {
    const a = artistById.get(id);
    try {
      let imageMediaId = null;
      const img = a.image?.url ?? (typeof a.image === "string" ? a.image : null);
      if (img && !SKIP_IMAGES && !DRY_RUN) {
        const m = await shopkit("POST", "/media/import-url", {
          url: driveDownloadUrl(img),
          alt: text(a.name),
        });
        if (m.status === 200) imageMediaId = m.data.id;
      }
      const handle = `artist-${slug(id)}`;
      const res = await upsert("collections", handle, {
        title: text(a.name),
        handle,
        descriptionHtml: toHtml(text(a.description)),
        type: "manual",
        published: a.active !== false,
        imageMediaId,
        productIds,
      });
      stats.collections[res.created ? "created" : "updated"]++;
    } catch (e) {
      stats.errors.push(`artist ${id}: ${e.message}`);
    }
  }
}

async function migrateOrders(stats) {
  const docs = readMongoExport(ordersFile);
  log(`orders file: ${docs.length} orders`);
  for (const d of docs) {
    const order = mapOrder(d);
    if (!order.externalId) {
      stats.errors.push("order without _id skipped");
      continue;
    }
    if (DRY_RUN) {
      stats.orders.created++;
      continue;
    }
    const res = await shopkit("POST", "/imports/orders", order);
    if (res.status !== 200)
      stats.errors.push(`order ${order.externalId}: ${res.status} ${JSON.stringify(res.data).slice(0, 300)}`);
    else stats.orders[res.data.created ? "created" : "updated"]++;
  }
}

async function main() {
  if (!SHOPKIT || !KEY) fail("Set SHOPKIT_URL and SHOPKIT_API_KEY (Admin → Settings → API & webhooks).");
  if (!SHEET && !ordersFile) fail("Set APPS_SCRIPT_URL and/or pass --orders <mongoexport.json>.");
  const ping = await shopkit("GET", "/products?limit=1");
  if (ping.status !== 200)
    fail(
      `Shopkit Admin API refused the key (${ping.status}). It needs products:read, products:write, orders:write.`,
    );
  const stats = {
    products: { created: 0, updated: 0 },
    collections: { created: 0, updated: 0 },
    orders: { created: 0, updated: 0 },
    errors: [],
  };
  log(DRY_RUN ? "DRY RUN: nothing will be written" : `migrating into ${SHOPKIT}`);
  if (SHEET) await migrateCatalog(stats);
  if (ordersFile) await migrateOrders(stats);
  const verb = DRY_RUN ? "would create" : "created";
  log(`products: ${stats.products.created} ${verb}, ${stats.products.updated} updated`);
  log(`collections: ${stats.collections.created} ${verb}, ${stats.collections.updated} updated`);
  log(`orders: ${stats.orders.created} ${verb}, ${stats.orders.updated} already there`);
  if (stats.errors.length) {
    log(`${stats.errors.length} problem(s):`);
    for (const e of stats.errors) log(`  - ${e}`);
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => fail(e.message));
}
