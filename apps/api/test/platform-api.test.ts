import { beginSetup, launchStore, saveOwnerStep, saveStorageStep, saveStoreStep } from "@shopkit/core";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { verifyWebhookSignature } from "@shopkit/core";
import { outboxEvents } from "@shopkit/db";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Jar, makeHarness, STRONG, type Harness } from "./harness.js";

let h: Harness;
beforeAll(async () => {
  h = await makeHarness({ OUTBOUND_ALLOW_PRIVATE_URLS: "true" });
});
afterAll(() => h.close());

beforeEach(async () => {
  await h.reset();
  await beginSetup(h.deps);
  const actor = { type: "setup" as const };
  await saveOwnerStep(h.deps, actor, { name: "Asha", email: "asha@pls.test", password: STRONG });
  await saveStorageStep(h.deps, actor, { provider: "local", mode: "live" });
  await saveStoreStep(h.deps, actor, {
    name: "PLS", email: "hello@pls.test", country: "IN", currency: "INR", timezone: "UTC", locale: "en-IN", weightUnit: "kg", publicUrl: "https://shop.test",
  });
  await launchStore(h.deps, actor);
});

export type Call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) => Promise<LightMyRequestResponse>;

export async function signIn(harness: Harness, email = "asha@pls.test", password = STRONG): Promise<Call> {
  const jar = new Jar();
  const res = jar.absorb(await harness.app.inject({ method: "POST", url: "/api/admin/auth/login", payload: { email, password } }));
  expect(res.statusCode).toBe(200);
  const csrf = res.json<{ csrf: string }>().csrf;
  return (method, url, payload) => harness.app.inject({ method, url, payload: payload as never, headers: { cookie: jar.header, "x-csrf-token": csrf } });
}

const withKey = (key: string) => (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) =>
  h.app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${key}` } });

describe("Admin API keys and /api/admin/v1", () => {
  it("issues a scoped key that works on v1 only, enforces scopes, and stops working when revoked", async () => {
    const admin = await signIn(h);
    const created = await admin("POST", "/api/admin/api-keys", { name: "ERP sync", scopes: ["products:read", "products:write"] });
    expect(created.statusCode).toBe(200);
    const { key, apiKey } = created.json<{ key: string; apiKey: { id: string; prefix: string } }>();
    expect(key).toMatch(/^shpk_[a-z0-9]{8}_/);
    expect(key).toContain(apiKey.prefix);

    const api = withKey(key);
    // No CSRF needed for a bearer key; writes are audited as the key.
    const product = await api("POST", "/api/admin/v1/products", { title: "Kurta", status: "active", variants: [{ options: [], price: 50_000 }] });
    expect(product.statusCode).toBe(200);
    expect((await api("GET", "/api/admin/v1/products")).statusCode).toBe(200);

    // Out-of-scope resource → 403; unversioned path rejects keys; sign-in routes stay internal.
    expect((await api("GET", "/api/admin/v1/orders")).statusCode).toBe(403);
    expect((await api("GET", "/api/admin/products")).statusCode).toBe(401);
    expect((await api("GET", "/api/admin/v1/api-keys")).statusCode).toBe(403);

    // The key list never returns the secret; last-used is tracked.
    const list = (await admin("GET", "/api/admin/api-keys")).json<{ keys: Record<string, unknown>[] }>();
    expect(JSON.stringify(list)).not.toContain(key);
    expect(list.keys[0]!.lastUsedAt).toBeTruthy();

    const audit = (await admin("GET", "/api/admin/audit?action=product.created")).json<{ items: { actorType: string; metadata: Record<string, unknown> }[] }>();
    const row = audit.items.find((i) => i.actorType === "api_key");
    if (row) expect(row.metadata.apiKeyId).toBe(apiKey.id);

    expect((await admin("DELETE", `/api/admin/api-keys/${apiKey.id}`)).statusCode).toBe(200);
    expect((await api("GET", "/api/admin/v1/products")).statusCode).toBe(401);
  });

  it("refuses scopes the creator lacks, expired keys, and rate-limits per key", async () => {
    const admin = await signIn(h);
    expect((await admin("POST", "/api/admin/api-keys", { name: "bad", scopes: ["settings:staff"] })).statusCode).toBe(422);
    expect((await admin("POST", "/api/admin/api-keys", { name: "old", scopes: ["products:read"], expiresAt: "2001-01-01T00:00:00Z" })).statusCode).toBe(422);

    const limited = (await admin("POST", "/api/admin/api-keys", { name: "tiny", scopes: ["products:read"], rateLimitPerMinute: 2 })).json<{ key: string }>().key;
    const api = withKey(limited);
    expect((await api("GET", "/api/admin/v1/products")).statusCode).toBe(200);
    expect((await api("GET", "/api/admin/v1/products")).statusCode).toBe(200);
    const third = await api("GET", "/api/admin/v1/products");
    expect(third.statusCode).toBe(429);
    // Other keys and session traffic keep their own buckets.
    expect((await admin("GET", "/api/admin/products")).statusCode).toBe(200);

    expect((await withKey("shpk_aaaaaaaa_" + "x".repeat(32))("GET", "/api/admin/v1/products")).statusCode).toBe(401);
  });

  it("serves the public OpenAPI document with versioned admin paths and no internal routes", async () => {
    const doc = (await h.app.inject({ method: "GET", url: "/api/openapi.json" })).json<{ paths: Record<string, unknown>; components: { securitySchemes: Record<string, unknown> } }>();
    const paths = Object.keys(doc.paths);
    expect(paths).toContain("/api/admin/v1/products");
    expect(paths.some((p) => p.startsWith("/api/storefront/"))).toBe(true);
    expect(paths.some((p) => p.startsWith("/api/setup") || p.startsWith("/api/admin/auth") || p === "/api/admin/products")).toBe(false);
    expect(doc.components.securitySchemes.apiKey).toBeTruthy();
  });

  it("manages webhook subscriptions: secret shown once, signed test ping, replay through the outbox", async () => {
    const admin = await signIn(h);
    const pings: { body: string; sig: string }[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        pings.push({ body, sig: String(req.headers["x-shopkit-signature"]) });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/in`;
    try {
      expect((await admin("POST", "/api/admin/webhooks", { url, topics: ["nope/never"] })).statusCode).toBe(422);
      const created = await admin("POST", "/api/admin/webhooks", { url, topics: ["orders/paid", "products/create"] });
      expect(created.statusCode).toBe(200);
      const { webhook, secret } = created.json<{ webhook: { id: string }; secret: string }>();
      expect(secret).toMatch(/^whsec_/);
      const list = await admin("GET", "/api/admin/webhooks");
      expect(list.json<{ topics: string[] }>().topics).toContain("customers/create");
      expect(list.body).not.toContain(secret);

      const test = await admin("POST", `/api/admin/webhooks/${webhook.id}/test`);
      expect(test.json()).toMatchObject({ ok: true, status: 204 });
      expect(verifyWebhookSignature(secret, pings[0]!.body, pings[0]!.sig)).toBe(true);

      const rotated = (await admin("POST", `/api/admin/webhooks/${webhook.id}/rotate-secret`)).json<{ secret: string }>().secret;
      expect(rotated).not.toBe(secret);

      // Creating a product records a webhook-routed outbox event; replay of a missing delivery is a 404.
      await admin("POST", "/api/admin/products", { title: "Kurta", status: "active", variants: [{ options: [], price: 100 }] });
      const types = (await h.deps.db.select({ type: outboxEvents.type }).from(outboxEvents)).map((e) => e.type);
      expect(types).toContain("product.created");
      expect((await admin("POST", "/api/admin/webhook-deliveries/0190a3c4-0000-7000-8000-000000000000/replay")).statusCode).toBe(404);
      expect((await admin("GET", `/api/admin/webhook-deliveries?subscriptionId=${webhook.id}`)).json()).toMatchObject({ items: [], nextCursor: null });

      expect((await admin("DELETE", `/api/admin/webhooks/${webhook.id}`)).statusCode).toBe(200);
    } finally {
      server.close();
    }
  });

  it("markets: display currencies, translated catalog text and theme strings", async () => {
    const admin = await signIn(h);
    expect((await admin("PUT", "/api/admin/settings/markets.config", { value: { currencies: [{ code: "USD", rate: 0.012 }], locales: ["hi"] } })).statusCode).toBe(200);
    expect((await h.app.inject({ method: "GET", url: "/api/storefront/markets" })).json()).toEqual({
      currency: "INR",
      currencies: [{ code: "INR", rate: 1 }, { code: "USD", rate: 0.012 }],
      locale: "en-IN",
      locales: ["en-IN", "hi"],
    });
    const p = (await admin("POST", "/api/admin/products", { title: "Kurta", handle: "kurta", status: "active", variants: [{ options: [], price: 100_000 }] })).json<{ id: string }>();
    const saved = await admin("PUT", `/api/admin/translations/hi/product/${p.id}`, { fields: { title: "कुर्ता" } });
    expect(saved.json()).toEqual({ fields: { title: "कुर्ता" } });
    expect((await admin("PUT", `/api/admin/translations/hi/product/${p.id}`, { fields: { price: "1" } })).statusCode).toBe(422);
    expect((await h.app.inject({ method: "GET", url: "/api/storefront/products/kurta?locale=hi" })).json()).toMatchObject({ title: "कुर्ता" });
    expect((await h.app.inject({ method: "GET", url: "/api/storefront/products/kurta" })).json()).toMatchObject({ title: "Kurta" });
    const list = (await h.app.inject({ method: "GET", url: "/api/storefront/products?locale=hi" })).json<{ items: { title: string }[] }>();
    expect(list.items[0]!.title).toBe("कुर्ता");
    await admin("PUT", "/api/admin/translations/hi/theme/strings", { fields: { "header.search": "खोजें" } });
    expect((await h.app.inject({ method: "GET", url: "/api/storefront/translations/hi/theme" })).json()).toEqual({ strings: { "header.search": "खोजें" } });
  });

  it("serves probes, Prometheus metrics and request ids", async () => {
    expect((await h.app.inject({ method: "GET", url: "/healthz" })).json()).toEqual({ ok: true });
    expect((await h.app.inject({ method: "GET", url: "/readyz" })).json()).toEqual({ ok: true });
    const echoed = await h.app.inject({ method: "GET", url: "/api/health", headers: { "x-request-id": "req-1234567890" } });
    expect(echoed.headers["x-request-id"]).toBe("req-1234567890");
    const minted = await h.app.inject({ method: "GET", url: "/api/health", headers: { "x-request-id": "bad id with spaces" } });
    expect(minted.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    await h.app.inject({ method: "GET", url: "/api/storefront/products" });
    const text = (await h.app.inject({ method: "GET", url: "/metrics" })).body;
    expect(text).toContain("# TYPE shopkit_http_requests_total counter");
    expect(text).toMatch(/shopkit_http_requests_total\{method="GET",route="\/api\/storefront\/products",status="200"\} \d+/);
    expect(text).toContain("shopkit_http_request_duration_seconds_bucket");
    expect(text).toMatch(/shopkit_outbox_pending \d+/);
  });
});
