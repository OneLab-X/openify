import { fileURLToPath } from "node:url";
import { beginSetup, launchStore, saveOwnerStep, saveStorageStep, saveStoreStep, setSetting } from "@shopkit/core";
import { eq, productVariants, providerCredentials, webhookSubscriptions } from "@shopkit/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Jar, makeHarness, STRONG, type Harness } from "./harness.js";

const APPS_DIR = fileURLToPath(new URL("../../../examples/apps", import.meta.url));
const DEMO_PERMISSIONS = ["orders:read", "provides:payment", "provides:admin_pages", "provides:storefront_sections", "provides:webhooks"];
const ADDRESS = { firstName: "Asha", lastName: "K", line1: "1 MG Road", city: "Bengaluru", province: "Karnataka", postalCode: "560001", country: "IN" };

let h: Harness;
let storeId: string;
beforeAll(async () => {
  h = await makeHarness({}, { appsDir: APPS_DIR });
});
afterAll(() => h.close());

beforeEach(async () => {
  await h.reset();
  storeId = await beginSetup(h.deps);
  const actor = { type: "setup" as const };
  await saveOwnerStep(h.deps, actor, { name: "Asha", email: "asha@pls.test", password: STRONG });
  await saveStorageStep(h.deps, actor, { provider: "local", mode: "live" });
  await saveStoreStep(h.deps, actor, { name: "PLS", email: "hello@pls.test", country: "IN", currency: "INR", timezone: "UTC", locale: "en-IN", weightUnit: "kg", publicUrl: "https://shop.test" });
  await launchStore(h.deps, actor);
  await setSetting(h.deps.db, storeId, "payments.mode", "test");
  await h.deps.apps!.publish(h.deps);
  await h.deps.apps!.sync(h.deps);
});

async function staff() {
  const jar = new Jar();
  const res = jar.absorb(await h.app.inject({ method: "POST", url: "/api/admin/auth/login", payload: { email: "asha@pls.test", password: STRONG } }));
  const csrf = res.json<{ csrf: string }>().csrf;
  return (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: unknown) =>
    h.app.inject({ method, url, payload: payload as never, headers: { cookie: jar.header, "x-csrf-token": csrf } });
}

function shopper() {
  const jar = new Jar();
  return async (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
    jar.absorb(await h.app.inject({ method, url, payload: payload as never, headers: { cookie: jar.header, "x-shopkit-client": "storefront" } }));
}

describe("apps", () => {
  it("a third-party package adds a payment provider and an admin page without core changes", async () => {
    const admin = await staff();
    const listed = (await admin("GET", "/api/admin/apps")).json<{ apps: { key: string; installed: boolean; permissions: string[] }[] }>();
    const demo = listed.apps.find((a) => a.key === "demo-pay")!;
    expect(demo).toMatchObject({ installed: false, permissions: DEMO_PERMISSIONS });
    expect((await admin("GET", "/api/admin/providers?kind=payment")).json<{ id: string }[]>().map((p) => p.id)).not.toContain("demo-pay");

    // The owner must approve exactly what the manifest asks for.
    expect((await admin("POST", "/api/admin/apps/demo-pay/install", { permissions: ["orders:read"] })).statusCode).toBe(422);
    const installed = await admin("POST", "/api/admin/apps/demo-pay/install", { permissions: DEMO_PERMISSIONS });
    expect(installed.statusCode).toBe(200);
    expect((await admin("POST", "/api/admin/apps/demo-pay/install", { permissions: DEMO_PERMISSIONS })).statusCode).toBe(409);

    // Provider is now offered; configure it like any built-in provider.
    expect((await admin("GET", "/api/admin/providers?kind=payment")).json<{ id: string }[]>().map((p) => p.id)).toContain("demo-pay");
    expect((await admin("PUT", "/api/admin/credentials/payment/demo-pay/test", { config: {}, secrets: { signingKey: "k".repeat(24) } })).statusCode).toBe(200);
    const subs = await h.deps.db.select().from(webhookSubscriptions);
    expect(subs.map((s) => s.url)).toEqual(["app://demo-pay"]);

    // Shopper pays with it end to end (redirect → app page → signed return → verify).
    const p = await admin("POST", "/api/admin/products", { title: "Kurta", status: "active", variants: [{ options: [], price: 120_000, inventory: [{ available: 4 }] }] });
    const [variant] = await h.deps.db.select().from(productVariants).where(eq(productVariants.productId, p.json<{ id: string }>().id));
    const s = shopper();
    await s("POST", "/api/storefront/cart/lines", { lines: [{ variantId: variant!.id, quantity: 1 }] });
    const { checkoutId } = (await s("POST", "/api/storefront/checkout")).json<{ checkoutId: string }>();
    const co = await s("PATCH", `/api/storefront/checkouts/${checkoutId}`, { email: "buyer@example.com", shippingAddress: ADDRESS, paymentProvider: "demo-pay" });
    expect(co.json()).toMatchObject({ paymentMethods: expect.arrayContaining([expect.objectContaining({ id: "demo-pay" })]) });
    const session = (await s("POST", `/api/storefront/checkouts/${checkoutId}/payment-session`, {})).json<{ flow: string; redirectUrl: string }>();
    expect(session.flow).toBe("redirect");
    const payUrl = new URL(session.redirectUrl);
    expect(payUrl.pathname).toBe("/api/apps/demo-pay/r/pay");
    const page = await h.app.inject({ method: "GET", url: payUrl.pathname + payUrl.search });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'self'");
    const href = /class="pay" href="([^"]+)"/.exec(page.body)![1]!.replace(/&#(\d+);/g, (_, c: string) => String.fromCharCode(Number(c)));
    const back = new URL(href);
    const { checkout: _c, provider: _p, ...payload } = Object.fromEntries(back.searchParams);
    const tampered = await s("POST", `/api/storefront/checkouts/${checkoutId}/verify`, { payload: { ...payload, amount: "1" } });
    expect(tampered.json<{ status: string }>().status).not.toBe("paid");
    const verified = await s("POST", `/api/storefront/checkouts/${checkoutId}/verify`, { payload });
    expect(verified.json()).toMatchObject({ status: "paid" });

    // Admin page in an iframe: signed session token, rendered with the app's own scoped API key.
    const opened = (await admin("POST", "/api/admin/apps/demo-pay/pages/orders/session")).json<{ src: string; title: string }>();
    expect(opened.title).toBe("Demo Pay");
    const src = new URL(opened.src);
    const html = await h.app.inject({ method: "GET", url: src.pathname + src.search });
    expect(html.statusCode).toBe(200);
    expect(html.body).toMatch(/PLS-?\d+|#?\d{4}/);
    expect(html.body).toContain("paid");
    expect((await h.app.inject({ method: "GET", url: src.pathname + "?session=forged.token.x" })).statusCode).toBe(401);
    expect((await admin("GET", "/api/admin/app-pages")).json()).toEqual({ pages: [{ app: "demo-pay", appName: "Demo Pay", slug: "orders", title: "Demo Pay" }] });

    // Storefront section, sanitised.
    expect((await h.app.inject({ method: "GET", url: "/api/storefront/app-sections" })).json()).toEqual({ sections: [{ app: "demo-pay", type: "badge", name: "Demo Pay badge" }] });
    const section = await h.app.inject({ method: "GET", url: `/api/storefront/app-sections/demo-pay/badge?settings=${encodeURIComponent(JSON.stringify({ text: "<img src=x onerror=alert(1)>Hi" }))}` });
    expect(section.json<{ html: string }>().html).not.toContain("<img");

    // Uninstall: provider gone, credentials off, webhooks removed, pages closed.
    expect((await admin("POST", "/api/admin/apps/demo-pay/uninstall")).statusCode).toBe(200);
    expect((await admin("GET", "/api/admin/providers?kind=payment")).json<{ id: string }[]>().map((x) => x.id)).not.toContain("demo-pay");
    const [cred] = await h.deps.db.select().from(providerCredentials).where(eq(providerCredentials.provider, "demo-pay"));
    expect(cred!.enabled).toBe(false);
    expect(await h.deps.db.$count(webhookSubscriptions)).toBe(0);
    expect((await h.app.inject({ method: "GET", url: src.pathname + src.search })).statusCode).toBe(404);
  });
});
