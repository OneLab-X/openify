import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  beginSetup,
  createProduct,
  createWebhook,
  launchStore,
  listDeliveries,
  replayFailedDeliveries,
  saveOwnerStep,
  saveStorageStep,
  saveStoreStep,
  updateWebhook,
  verifyWebhookSignature,
  WEBHOOK_DISABLE_AFTER,
  AppHost,
  installApp,
} from "@shopkit/core";
import { eq, webhookSubscriptions } from "@shopkit/db";
import { resetDatabase } from "@shopkit/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { loadWorkerConfig } from "../src/config.js";
import { createRuntime, type WorkerRuntime } from "../src/runtime.js";

const silent = { info() {}, warn() {}, error() {} };
const staff = { type: "setup" as const };
let rt: WorkerRuntime;
let storeId: string;

/** A receiver we can take down and bring back. */
interface Received {
  topic: string;
  eventId: string;
  signature: string;
  replay: boolean;
  body: string;
}
let up = false;
const received: Received[] = [];
let server: Server;
let url: string;

beforeAll(async () => {
  const env = {
    DATABASE_URL: inject("databaseUrl"),
    REDIS_URL: inject("redisUrl"),
    PUBLIC_URL: "https://shop.test",
    SESSION_SECRET: "s".repeat(32),
    SHOPKIT_MASTER_KEY: randomBytes(32).toString("base64"),
    SHOPKIT_DATA_DIR: "/tmp/shopkit-worker-test",
    OUTBOUND_ALLOW_PRIVATE_URLS: "true",
    WEBHOOK_BACKOFF_MS: "2",
  };
  rt = createRuntime(loadWorkerConfig(env), silent, env);
  await resetDatabase(rt.deps);
  await rt.deps.redis.flushdb();
  storeId = await beginSetup(rt.deps);
  await saveOwnerStep(rt.deps, staff, { name: "Asha", email: "asha@pls.test", password: "violet-Trombone-47-sunrise" });
  await saveStorageStep(rt.deps, staff, { provider: "local", mode: "live" });
  await saveStoreStep(rt.deps, staff, { name: "PLS", email: "hello@pls.test", country: "IN", currency: "INR", timezone: "UTC", locale: "en-IN", weightUnit: "kg", publicUrl: "https://shop.test" });
  await launchStore(rt.deps, staff);

  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      if (!up) return res.writeHead(503).end("down for maintenance");
      received.push({
        topic: String(req.headers["x-shopkit-topic"]),
        eventId: String(req.headers["x-shopkit-event-id"]),
        signature: String(req.headers["x-shopkit-signature"]),
        replay: req.headers["x-shopkit-replay"] === "true",
        body,
      });
      res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks`;
});
afterAll(async () => {
  server.close();
  await rt.close();
});

async function drain(until: () => Promise<boolean>, ms = 20_000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    await rt.dispatchOnce();
    if (await until()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out waiting for webhook deliveries");
}

describe("outgoing webhooks", () => {
  it("retries through a receiver outage, then delivers signed payloads exactly once per event", async () => {
    const { secret, webhook } = await createWebhook(rt.deps, staff, storeId, { url, topics: ["products/create", "products/update"] });

    up = false;
    const product = await createProduct(rt.deps, staff, storeId, { title: "Kurta", status: "active", variants: [{ options: [], price: 50_000 }] });
    // While down, attempts pile up on the pending delivery.
    await drain(async () => {
      const { items } = await listDeliveries(rt.deps, storeId, { subscriptionId: webhook.id });
      return (items[0]?.attempts ?? 0) >= 2;
    });
    expect(received).toHaveLength(0);
    const pending = (await listDeliveries(rt.deps, storeId, { subscriptionId: webhook.id })).items[0]!;
    expect(pending.status).toBe("pending");
    expect(pending.responseStatus).toBe(503);

    // Receiver comes back: the next backoff attempt succeeds.
    up = true;
    await drain(async () => (await listDeliveries(rt.deps, storeId, { status: "success" })).items.length === 1);
    expect(received).toHaveLength(1);
    const got = received[0]!;
    expect(got.topic).toBe("products/create");
    expect(verifyWebhookSignature(secret, got.body, got.signature)).toBe(true);
    expect(verifyWebhookSignature("whsec_wrong", got.body, got.signature)).toBe(false);
    const body = JSON.parse(got.body) as { id: string; product: { id: string; title: string } };
    expect(body.product).toMatchObject({ id: product.id, title: "Kurta" });
    expect(body.id).toBe(got.eventId);
  });

  it("auto-disables after repeated failures and replays failed deliveries with the original payload and event id", async () => {
    received.length = 0;
    const { webhook } = await createWebhook(rt.deps, staff, storeId, { url, topics: ["products/create"] });
    // Speed up: exhaust retries immediately by marking these deliveries as on their last attempt.
    up = false;
    const created: string[] = [];
    for (let i = 0; i < WEBHOOK_DISABLE_AFTER; i++) {
      created.push((await createProduct(rt.deps, staff, storeId, { title: `P${i}`, status: "active", variants: [{ options: [], price: 100 }] })).id);
    }
    await drain(async () => {
      const [s] = await rt.deps.db.select().from(webhookSubscriptions).where(eq(webhookSubscriptions.id, webhook.id));
      return !s!.enabled;
    }, 60_000);
    const [disabled] = await rt.deps.db.select().from(webhookSubscriptions).where(eq(webhookSubscriptions.id, webhook.id));
    expect(disabled!.disabledReason).toMatch(/in a row failed/);
    const failed = (await listDeliveries(rt.deps, storeId, { subscriptionId: webhook.id, status: "failed" })).items;
    expect(failed).toHaveLength(WEBHOOK_DISABLE_AFTER);
    expect(received.filter((r) => r.topic === "products/create")).toHaveLength(0);

    // Merchant fixes the receiver, re-enables and replays everything that failed.
    up = true;
    await updateWebhook(rt.deps, staff, storeId, webhook.id, { url, topics: ["products/create"], enabled: true });
    expect((await replayFailedDeliveries(rt.deps, staff, storeId, webhook.id)).replayed).toBe(WEBHOOK_DISABLE_AFTER);
    // A second replay request does not duplicate deliveries still in flight or done.
    expect((await replayFailedDeliveries(rt.deps, staff, storeId, webhook.id)).replayed).toBe(0);
    await drain(async () => received.filter((r) => r.replay).length === WEBHOOK_DISABLE_AFTER);
    const replayed = received.filter((r) => r.replay);
    expect(new Set(replayed.map((r) => r.eventId))).toEqual(new Set(failed.map((f) => f.eventId)));
    expect(replayed.map((r) => (JSON.parse(r.body) as { product: { id: string } }).product.id).sort()).toEqual([...created].sort());
  }, 90_000);

  it("delivers to an installed app's in-process handler with the same delivery log", async () => {
    const seen: string[] = [];
    const host = new AppHost(silent);
    host.add({
      source: "inline",
      manifest: { id: "hook-app", name: "Hook app", version: "1.0.0", permissions: ["provides:webhooks"] },
      definition: { webhooks: { "products/create": (payload) => void seen.push((payload.product as { title: string }).title) } },
    });
    rt.deps.apps = host;
    await installApp(rt.deps, { type: "system", permissions: ["*"] }, storeId, "hook-app", ["provides:webhooks"]);
    await createProduct(rt.deps, staff, storeId, { title: "Saree", status: "active", variants: [{ options: [], price: 100 }] });
    await drain(async () => seen.includes("Saree"));
    const appDeliveries = (await listDeliveries(rt.deps, storeId, { status: "success" })).items.filter((d) => d.topic === "products/create");
    expect(appDeliveries.length).toBeGreaterThan(0);
  });
});
