import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beginSetup, launchStore, saveOwnerStep, saveStorageStep, saveStoreStep } from "@shopkit/core";
import { collections, orderLines, orders, products } from "@shopkit/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Jar, makeHarness, PNG, STRONG, type Harness } from "./harness.js";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../../../scripts/migrate-pls.mjs", import.meta.url));

let h: Harness;
let apiUrl: string;
let sheet: Server;
let sheetUrl: string;
let key: string;
let ordersFile: string;

beforeAll(async () => {
  h = await makeHarness({ OUTBOUND_ALLOW_PRIVATE_URLS: "true" });
  await h.reset();
  await beginSetup(h.deps);
  const actor = { type: "setup" as const };
  await saveOwnerStep(h.deps, actor, { name: "Asha", email: "asha@pls.test", password: STRONG });
  await saveStorageStep(h.deps, actor, { provider: "local", mode: "live" });
  await saveStoreStep(h.deps, actor, { name: "PLS", email: "hello@pls.test", country: "IN", currency: "INR", timezone: "UTC", locale: "en-IN", weightUnit: "kg", publicUrl: "https://shop.test" });
  await launchStore(h.deps, actor);
  apiUrl = await h.app.listen({ port: 0, host: "127.0.0.1" });

  // Fake Apps Script (POST actions + public feed) that also serves a product image.
  sheet = createServer((req, res) => {
    if (req.url?.startsWith("/img/")) return res.writeHead(200, { "content-type": "image/png" }).end(PNG);
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      const { action } = JSON.parse(body || "{}") as { action?: string };
      const reply = (x: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(x));
      if (action === "login") return reply({ ok: true, token: "t" });
      if (action === "listProducts")
        return reply({
          ok: true,
          products: [
            { id: "madhubani-fish", name: "Madhubani Fish", description: "Hand painted.\n\nOn paper.", category: "paintings", quantity: 2, price: 1500, artistId: "a1", images: [{ url: `${sheetUrl}/img/fish.png` }], active: true },
            { id: "clay-mug", name: "Clay Mug", description: "", category: "pottery", quantity: 0, price: 350, artistId: "", images: [], active: false },
          ],
        });
      if (action === "listArtists") return reply({ ok: true, artists: [{ id: "a1", name: "Sita Devi", description: "Mithila artist", image: null, active: true }] });
      if (action === "listCategories") return reply({ ok: true, categories: [{ id: "paintings", name: "Paintings", active: true }, { id: "pottery", name: "Pottery", active: true }] });
      reply({ ok: false, error: "unknown" });
    });
  });
  await new Promise<void>((r) => sheet.listen(0, "127.0.0.1", r));
  sheetUrl = `http://127.0.0.1:${(sheet.address() as AddressInfo).port}`;

  const jar = new Jar();
  const login = jar.absorb(await h.app.inject({ method: "POST", url: "/api/admin/auth/login", payload: { email: "asha@pls.test", password: STRONG } }));
  const created = await h.app.inject({
    method: "POST",
    url: "/api/admin/api-keys",
    payload: { name: "PLS migration", scopes: ["products:read", "products:write", "orders:write"], rateLimitPerMinute: 10_000 },
    headers: { cookie: jar.header, "x-csrf-token": login.json<{ csrf: string }>().csrf },
  });
  key = created.json<{ key: string }>().key;

  ordersFile = join(await mkdtemp(join(tmpdir(), "pls-")), "orders.json");
  await writeFile(
    ordersFile,
    [
      { _id: "PLS-240501-AB12", createdAt: { $date: "2024-05-01T10:00:00Z" }, status: "delivered", product: "Madhubani Fish", productId: "madhubani-fish", category: "paintings", quantity: 1, name: "Bina Rao", mobile: "9876543210", address: "1 MG Road, Bengaluru", pincode: "560001", notes: "", email: "bina@example.com", amount: 1500, payment: "paid", razorpayOrderId: "order_1", razorpayPaymentId: "pay_1", refunded: 0 },
      { _id: "PLS-240502-CD34", createdAt: { $date: "2024-05-02T10:00:00Z" }, status: "pending", product: "Clay Mug", productId: "clay-mug", category: "pottery", quantity: 2, name: "Ravi", mobile: "", address: "", pincode: "", notes: "WhatsApp order", email: "", amount: null, payment: "", refunded: 0 },
    ]
      .map((d) => JSON.stringify(d))
      .join("\n"),
  );
});
afterAll(async () => {
  sheet.close();
  await h.close();
});

const migrate = (...extra: string[]) =>
  run(process.execPath, [SCRIPT, "--orders", ordersFile, ...extra], {
    env: { ...process.env, SHOPKIT_URL: apiUrl, SHOPKIT_API_KEY: key, APPS_SCRIPT_URL: sheetUrl, ADMIN_USERNAME: "admin", ADMIN_PASSWORD: "pw" },
  });

describe("PLS migration script", () => {
  it("dry-run writes nothing; a real run imports catalog, images and orders; a re-run duplicates nothing", async () => {
    const dry = await migrate("--dry-run");
    expect(dry.stdout).toContain("DRY RUN");
    expect(dry.stdout).toMatch(/products: 2 would create/);
    expect(await h.deps.db.$count(products)).toBe(0);
    expect(await h.deps.db.$count(orders)).toBe(0);

    const first = await migrate();
    expect(first.stdout).toMatch(/products: 2 created/);
    expect(first.stdout).toMatch(/orders: 2 created/);
    const fish = (await h.deps.db.select().from(products)).find((p) => p.handle === "madhubani-fish")!;
    expect(fish).toMatchObject({ title: "Madhubani Fish", vendor: "Sita Devi", status: "active" });
    expect(fish.descriptionHtml).toContain("<p>On paper.</p>");
    expect((await h.deps.db.select().from(collections)).map((c) => c.handle).sort()).toEqual(["artist-a1", "paintings", "pottery"]);
    const imported = await h.deps.db.select().from(orders);
    expect(imported.find((o) => o.name === "PLS-240501-AB12")).toMatchObject({ total: 150_000, financialStatus: "paid", fulfillmentStatus: "fulfilled", status: "closed" });
    const lines = await h.deps.db.select().from(orderLines);
    expect(lines.find((l) => l.sku === "madhubani-fish")?.variantId).toBeTruthy();

    const second = await migrate();
    expect(second.stdout).toMatch(/products: 0 created, 2 updated/);
    expect(second.stdout).toMatch(/orders: 0 created, 2 already there/);
    expect(await h.deps.db.$count(products)).toBe(2);
    expect(await h.deps.db.$count(orders)).toBe(2);
    expect(await h.deps.db.$count(collections)).toBe(3);
  }, 120_000);
});
