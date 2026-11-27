import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  and,
  desc,
  eq,
  isNull,
  lt,
  sql,
  uuidv7,
  webhookDeliveries,
  webhookSubscriptions,
  type Executor,
} from "@shopkit/db";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { getCollectionAdmin } from "../catalog/collections.js";
import { assertPublicUrl } from "../catalog/media.js";
import { getProductAdmin } from "../catalog/products.js";
import { getCustomerAdmin } from "../commerce/customers.js";
import { getOrderAdmin } from "../commerce/orders.js";
import { now, type Actor, type CoreDeps } from "../deps.js";
import { AppError } from "../errors.js";
import { enqueueEvent, type OutboxEvent } from "../outbox.js";
import { openJson, sealJson } from "../secrets.js";

/** Topics a subscription can listen to (Shopify-style names). */
export const WEBHOOK_TOPICS = [
  "orders/create",
  "orders/paid",
  "orders/cancelled",
  "orders/fulfilled",
  "refunds/create",
  "products/create",
  "products/update",
  "products/delete",
  "collections/create",
  "collections/update",
  "collections/delete",
  "customers/create",
  "app/uninstalled",
] as const;
export type WebhookTopic = (typeof WEBHOOK_TOPICS)[number];

/** Outbox event → webhook topic. */
export const EVENT_TOPICS: Partial<Record<string, WebhookTopic>> = {
  "order.placed": "orders/create",
  "order.paid": "orders/paid",
  "order.cancelled": "orders/cancelled",
  "order.fulfillment_updated": "orders/fulfilled",
  "order.refunded": "refunds/create",
  "product.created": "products/create",
  "product.updated": "products/update",
  "product.deleted": "products/delete",
  "collection.created": "collections/create",
  "collection.updated": "collections/update",
  "collection.deleted": "collections/delete",
  "customer.created": "customers/create",
  "app.uninstalled": "app/uninstalled",
};

/** A subscription is switched off after this many deliveries in a row exhaust their retries. */
export const WEBHOOK_DISABLE_AFTER = 5;
/** Delivery retry policy (BullMQ exponential backoff): 12 attempts from 10 s ≈ 5.7 hours in all. */
export const WEBHOOK_ATTEMPTS = 12;
export const WEBHOOK_BACKOFF_MS = 10_000;
const TIMEOUT_MS = 10_000;

export const webhookInput = z.object({
  url: z.url().max(2000),
  topics: z.array(z.enum(WEBHOOK_TOPICS)).min(1),
  description: z.string().trim().max(200).nullable().optional(),
  enabled: z.boolean().default(true),
});
export type WebhookInput = z.input<typeof webhookInput>;

const secretAad = (storeId: string, id: string) => `${storeId}|webhook|subscription|${id}`;

type SubRow = typeof webhookSubscriptions.$inferSelect;
export interface WebhookSubscriptionView {
  id: string;
  url: string;
  topics: string[];
  description: string | null;
  enabled: boolean;
  disabledAt: Date | null;
  disabledReason: string | null;
  consecutiveFailures: number;
  appInstallationId: string | null;
  createdAt: Date;
  updatedAt: Date;
}
const subView = (r: SubRow): WebhookSubscriptionView => ({
  id: r.id,
  url: r.url,
  topics: r.topics,
  description: r.description,
  enabled: r.enabled,
  disabledAt: r.disabledAt,
  disabledReason: r.disabledReason,
  consecutiveFailures: r.consecutiveFailures,
  appInstallationId: r.appInstallationId,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

/** HMAC signature header value: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. */
export function signWebhook(secret: string, body: string, timestamp: number): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

/** Receiver-side check (documented for integrators; used by the app SDK and tests). */
export function verifyWebhookSignature(
  secret: string,
  body: string,
  header: string,
  opts: { toleranceSeconds?: number; now?: number } = {},
): boolean {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1) return false;
  const nowS = Math.floor((opts.now ?? Date.now()) / 1000);
  if (Math.abs(nowS - t) > (opts.toleranceSeconds ?? 300)) return false;
  const expected = Buffer.from(signWebhook(secret, body, t).split("v1=")[1]!, "hex");
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const APP_URL = /^app:\/\/([a-z0-9-]+)$/;

async function assertUrl(deps: CoreDeps, url: string) {
  if (APP_URL.test(url))
    throw new AppError("validation_failed", "app:// URLs are reserved for installed apps");
  const u = await assertPublicUrl(url, deps.allowPrivateUrls ?? false);
  if (u.protocol !== "https:" && !deps.allowPrivateUrls)
    throw new AppError("validation_failed", "Webhook URLs must use https");
}

export async function listWebhooks(
  deps: Pick<CoreDeps, "db">,
  storeId: string,
): Promise<WebhookSubscriptionView[]> {
  const rows = await deps.db
    .select()
    .from(webhookSubscriptions)
    .where(eq(webhookSubscriptions.storeId, storeId))
    .orderBy(desc(webhookSubscriptions.createdAt));
  return rows.map(subView);
}

async function getSub(db: Executor, storeId: string, id: string): Promise<SubRow> {
  const [row] = await db
    .select()
    .from(webhookSubscriptions)
    .where(and(eq(webhookSubscriptions.storeId, storeId), eq(webhookSubscriptions.id, id)));
  if (!row) throw new AppError("not_found", "Webhook not found");
  return row;
}

/** Creates a subscription; the signing secret is returned once. */
export async function createWebhook(
  deps: CoreDeps,
  actor: Actor,
  storeId: string,
  input: WebhookInput,
  opts: { appInstallationId?: string; db?: Executor } = {},
): Promise<{ webhook: WebhookSubscriptionView; secret: string }> {
  const d = webhookInput.parse(input);
  if (!(opts.appInstallationId && APP_URL.test(d.url))) await assertUrl(deps, d.url);
  const id = uuidv7();
  const secret = `whsec_${randomBytes(32).toString("base64url")}`;
  const db = opts.db ?? deps.db;
  const [row] = await db
    .insert(webhookSubscriptions)
    .values({
      id,
      storeId,
      url: d.url,
      topics: [...new Set(d.topics)],
      description: d.description ?? null,
      enabled: d.enabled,
      secret: sealJson({ secret }, secretAad(storeId, id), deps.keyring),
      appInstallationId: opts.appInstallationId ?? null,
    })
    .returning();
  await writeAudit(db, actor, {
    storeId,
    action: "webhook.created",
    resourceType: "webhook",
    resourceId: id,
    metadata: { url: d.url, topics: d.topics },
  });
  return { webhook: subView(row!), secret };
}

/** Edits a subscription. Re-enabling clears the failure counter. */
export async function updateWebhook(
  deps: CoreDeps,
  actor: Actor,
  storeId: string,
  id: string,
  input: WebhookInput,
): Promise<WebhookSubscriptionView> {
  const d = webhookInput.parse(input);
  const current = await getSub(deps.db, storeId, id);
  if (d.url !== current.url) await assertUrl(deps, d.url);
  if (current.appInstallationId && d.url !== current.url)
    throw new AppError("conflict", "This webhook belongs to an app");
  const reenable = d.enabled && !current.enabled;
  const [row] = await deps.db
    .update(webhookSubscriptions)
    .set({
      url: d.url,
      topics: [...new Set(d.topics)],
      description: d.description ?? null,
      enabled: d.enabled,
      ...(reenable ? { disabledAt: null, disabledReason: null, consecutiveFailures: 0 } : {}),
      ...(!d.enabled && current.enabled
        ? { disabledAt: now(deps), disabledReason: "Disabled by staff" }
        : {}),
    })
    .where(eq(webhookSubscriptions.id, id))
    .returning();
  await writeAudit(deps.db, actor, {
    storeId,
    action: "webhook.updated",
    resourceType: "webhook",
    resourceId: id,
    metadata: { url: d.url, topics: d.topics, enabled: d.enabled },
  });
  return subView(row!);
}

export async function rotateWebhookSecret(
  deps: CoreDeps,
  actor: Actor,
  storeId: string,
  id: string,
): Promise<{ secret: string }> {
  await getSub(deps.db, storeId, id);
  const secret = `whsec_${randomBytes(32).toString("base64url")}`;
  await deps.db
    .update(webhookSubscriptions)
    .set({ secret: sealJson({ secret }, secretAad(storeId, id), deps.keyring) })
    .where(eq(webhookSubscriptions.id, id));
  await writeAudit(deps.db, actor, {
    storeId,
    action: "webhook.secret_rotated",
    resourceType: "webhook",
    resourceId: id,
  });
  return { secret };
}

export async function deleteWebhook(
  deps: CoreDeps,
  actor: Actor,
  storeId: string,
  id: string,
): Promise<void> {
  await getSub(deps.db, storeId, id);
  await deps.db.delete(webhookSubscriptions).where(eq(webhookSubscriptions.id, id));
  await writeAudit(deps.db, actor, {
    storeId,
    action: "webhook.deleted",
    resourceType: "webhook",
    resourceId: id,
  });
}

export const deliveryQuery = z.object({
  subscriptionId: z.uuid().optional(),
  status: z.enum(["pending", "success", "failed"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  /** Id of the last row of the previous page. */
  cursor: z.uuid().optional(),
});

export async function listDeliveries(
  deps: Pick<CoreDeps, "db">,
  storeId: string,
  query: z.input<typeof deliveryQuery>,
) {
  const q = deliveryQuery.parse(query);
  const conds = [eq(webhookDeliveries.storeId, storeId)];
  if (q.subscriptionId) conds.push(eq(webhookDeliveries.subscriptionId, q.subscriptionId));
  if (q.status) conds.push(eq(webhookDeliveries.status, q.status));
  // UUIDv7 ids sort by creation time.
  if (q.cursor) conds.push(lt(webhookDeliveries.id, q.cursor));
  const rows = await deps.db
    .select()
    .from(webhookDeliveries)
    .where(and(...conds))
    .orderBy(desc(webhookDeliveries.id))
    .limit(q.limit + 1);
  const items = rows.slice(0, q.limit);
  return { items, nextCursor: rows.length > q.limit ? items.at(-1)!.id : null };
}

/** The resource snapshot sent for a topic, taken when the event is fanned out (so replays resend it). */
export async function buildWebhookPayload(
  deps: CoreDeps,
  event: OutboxEvent,
  topic: WebhookTopic,
): Promise<Record<string, unknown>> {
  const p = event.payload;
  const base = { id: event.id, topic, createdAt: new Date(event.createdAt).toISOString() };
  const safe = async (load: () => Promise<unknown>) => {
    try {
      return await load();
    } catch (err) {
      if (err instanceof AppError && err.code === "not_found") return null;
      throw err;
    }
  };
  switch (topic) {
    case "orders/create":
    case "orders/paid":
    case "orders/cancelled":
    case "orders/fulfilled":
      return { ...base, order: await safe(() => getOrderAdmin(deps, event.storeId, String(p.orderId))) };
    case "refunds/create":
      return {
        ...base,
        refundId: p.refundId ?? null,
        order: await safe(() => getOrderAdmin(deps, event.storeId, String(p.orderId))),
      };
    case "products/create":
    case "products/update":
      return {
        ...base,
        product: await safe(() => getProductAdmin(deps, event.storeId, String(p.productId))),
      };
    case "products/delete":
      return { ...base, product: { id: p.productId, handle: p.handle ?? null } };
    case "collections/create":
    case "collections/update":
      return {
        ...base,
        collection: await safe(() => getCollectionAdmin(deps, event.storeId, String(p.collectionId))),
      };
    case "collections/delete":
      return { ...base, collection: { id: p.collectionId, handle: p.handle ?? null } };
    case "customers/create":
      return {
        ...base,
        customer: await safe(() => getCustomerAdmin(deps.db, event.storeId, String(p.customerId))),
      };
    case "app/uninstalled":
      return { ...base, app: { id: p.appId ?? null, installationId: p.installationId ?? null } };
  }
}

/**
 * Creates one delivery row per matching enabled subscription (idempotent: unique per subscription +
 * event) and returns the ids of every still-pending delivery for the event, so a retried fan-out
 * re-queues anything a crash left behind.
 */
export async function fanOutWebhooks(deps: CoreDeps, event: OutboxEvent): Promise<string[]> {
  const topic = EVENT_TOPICS[event.type];
  if (!topic) return [];
  const subs = await deps.db
    .select({ id: webhookSubscriptions.id, appInstallationId: webhookSubscriptions.appInstallationId })
    .from(webhookSubscriptions)
    .where(
      and(
        eq(webhookSubscriptions.storeId, event.storeId),
        eq(webhookSubscriptions.enabled, true),
        sql`${topic} = any(${webhookSubscriptions.topics})`,
      ),
    );
  // app/uninstalled only goes to the app that was removed.
  const targets =
    topic === "app/uninstalled"
      ? subs.filter((s) => s.appInstallationId === event.payload.installationId)
      : subs;
  if (targets.length === 0) return [];
  const payload = await buildWebhookPayload(deps, event, topic);
  await deps.db
    .insert(webhookDeliveries)
    .values(
      targets.map((s) => ({
        storeId: event.storeId,
        subscriptionId: s.id,
        eventId: event.id,
        topic,
        payload,
      })),
    )
    .onConflictDoNothing();
  const pending = await deps.db
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.eventId, event.id),
        eq(webhookDeliveries.status, "pending"),
        isNull(webhookDeliveries.replayOf),
      ),
    );
  return pending.map((r) => r.id);
}

export class WebhookDeliveryError extends Error {}

/**
 * Sends one delivery attempt. Non-2xx, timeouts and network errors throw WebhookDeliveryError so the
 * queue retries with backoff; `finalAttempt` marks the delivery failed and counts it against the
 * subscription, which is disabled after WEBHOOK_DISABLE_AFTER failures in a row.
 */
export async function deliverWebhook(
  deps: CoreDeps,
  deliveryId: string,
  opts: { finalAttempt?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<{ status: "success" | "skipped"; responseStatus?: number; reason?: string }> {
  const [d] = await deps.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId));
  if (!d) return { status: "skipped", reason: "delivery not found" };
  if (d.status === "success") return { status: "skipped", reason: "already delivered" };
  const [sub] = await deps.db
    .select()
    .from(webhookSubscriptions)
    .where(eq(webhookSubscriptions.id, d.subscriptionId));
  if (!sub) return { status: "skipped", reason: "subscription removed" };
  // A disabled subscription keeps its log; staff replay once the receiver is back.
  if (!sub.enabled && !d.replayOf) {
    await deps.db
      .update(webhookDeliveries)
      .set({ status: "failed", error: "Subscription disabled" })
      .where(eq(webhookDeliveries.id, d.id));
    return { status: "skipped", reason: "subscription disabled" };
  }

  const { secret } = openJson<{ secret: string }>(sub.secret, secretAad(sub.storeId, sub.id), deps.keyring);
  const body = JSON.stringify(d.payload);
  const at = now(deps);
  const ts = Math.floor(at.getTime() / 1000);
  const started = Date.now();
  let responseStatus: number | null = null;
  let responseBody: string | null = null;
  let error: string | null = null;
  const appKey = APP_URL.exec(sub.url)?.[1];
  try {
    if (appKey) {
      // In-process app handler: same retries, log and replay as HTTP receivers.
      if (!deps.apps) throw new Error("Apps are not loaded in this process");
      await deps.apps.dispatchWebhook(deps, sub.storeId, appKey, d.topic, d.payload);
      responseStatus = 200;
    } else {
      await assertUrl(deps, sub.url);
      const res = await (opts.fetchImpl ?? fetch)(sub.url, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          "content-type": "application/json",
          "user-agent": "Shopkit-Webhooks/1",
          "x-shopkit-topic": d.topic,
          "x-shopkit-event-id": d.eventId,
          "x-shopkit-delivery-id": d.id,
          "x-shopkit-store-id": d.storeId,
          "x-shopkit-signature": signWebhook(secret, body, ts),
          ...(d.replayOf ? { "x-shopkit-replay": "true" } : {}),
        },
        body,
      });
      responseStatus = res.status;
      responseBody = (await res.text().catch(() => "")).slice(0, 2000);
      if (res.status < 200 || res.status >= 300) error = `Receiver answered ${res.status}`;
    }
  } catch (err) {
    error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
  }
  const durationMs = Date.now() - started;

  if (!error) {
    await deps.db.transaction(async (tx) => {
      await tx
        .update(webhookDeliveries)
        .set({
          status: "success",
          attempts: sql`${webhookDeliveries.attempts} + 1`,
          responseStatus,
          responseBody,
          error: null,
          durationMs,
          lastAttemptAt: at,
          deliveredAt: at,
        })
        .where(eq(webhookDeliveries.id, d.id));
      await tx
        .update(webhookSubscriptions)
        .set({ consecutiveFailures: 0 })
        .where(eq(webhookSubscriptions.id, sub.id));
    });
    return { status: "success", responseStatus: responseStatus! };
  }

  await deps.db.transaction(async (tx) => {
    await tx
      .update(webhookDeliveries)
      .set({
        status: opts.finalAttempt ? "failed" : "pending",
        attempts: sql`${webhookDeliveries.attempts} + 1`,
        responseStatus,
        responseBody,
        error,
        durationMs,
        lastAttemptAt: at,
      })
      .where(eq(webhookDeliveries.id, d.id));
    if (opts.finalAttempt && !d.replayOf) {
      const [s] = await tx
        .update(webhookSubscriptions)
        .set({ consecutiveFailures: sql`${webhookSubscriptions.consecutiveFailures} + 1` })
        .where(eq(webhookSubscriptions.id, sub.id))
        .returning({
          failures: webhookSubscriptions.consecutiveFailures,
          enabled: webhookSubscriptions.enabled,
        });
      if (s && s.enabled && s.failures >= WEBHOOK_DISABLE_AFTER) {
        await tx
          .update(webhookSubscriptions)
          .set({
            enabled: false,
            disabledAt: at,
            disabledReason: `${s.failures} deliveries in a row failed after every retry`,
          })
          .where(eq(webhookSubscriptions.id, sub.id));
        await writeAudit(
          tx,
          { type: "system" },
          {
            storeId: sub.storeId,
            action: "webhook.auto_disabled",
            resourceType: "webhook",
            resourceId: sub.id,
            metadata: { url: sub.url, failures: s.failures },
          },
        );
        await enqueueEvent(tx, {
          storeId: sub.storeId,
          type: "webhook.disabled",
          payload: { subscriptionId: sub.id, url: sub.url, failures: s.failures },
        });
      }
    }
  });
  throw new WebhookDeliveryError(error);
}

/**
 * Manual replay: a new delivery with the original payload and event id (receivers that dedupe on
 * X-Shopkit-Event-Id stay idempotent), queued through the outbox.
 */
export async function replayDelivery(
  deps: CoreDeps,
  actor: Actor,
  storeId: string,
  deliveryId: string,
): Promise<{ deliveryId: string }> {
  return deps.db.transaction(async (tx) => {
    const [orig] = await tx
      .select()
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.storeId, storeId), eq(webhookDeliveries.id, deliveryId)));
    if (!orig) throw new AppError("not_found", "Delivery not found");
    const [row] = await tx
      .insert(webhookDeliveries)
      .values({
        storeId,
        subscriptionId: orig.subscriptionId,
        eventId: orig.eventId,
        topic: orig.topic,
        payload: orig.payload,
        replayOf: orig.replayOf ?? orig.id,
      })
      .returning({ id: webhookDeliveries.id });
    await enqueueEvent(tx, {
      storeId,
      type: "webhook.replay_requested",
      payload: { deliveryIds: [row!.id] },
    });
    await writeAudit(tx, actor, {
      storeId,
      action: "webhook.replayed",
      resourceType: "webhook_delivery",
      resourceId: orig.id,
    });
    return { deliveryId: row!.id };
  });
}

/** Replays every failed delivery of a subscription (after an outage) that has no successful replay yet. */
export async function replayFailedDeliveries(
  deps: CoreDeps,
  actor: Actor,
  storeId: string,
  subscriptionId: string,
): Promise<{ replayed: number }> {
  await getSub(deps.db, storeId, subscriptionId);
  return deps.db.transaction(async (tx) => {
    const failed = await tx.execute<{
      id: string;
      event_id: string;
      topic: string;
      payload: Record<string, unknown>;
    }>(sql`
      select d.id, d.event_id, d.topic, d.payload from ${webhookDeliveries} d
      where d.store_id = ${storeId} and d.subscription_id = ${subscriptionId} and d.status = 'failed' and d.replay_of is null
        and not exists (select 1 from ${webhookDeliveries} r where r.replay_of = d.id and r.status in ('success', 'pending'))
      order by d.id limit 1000`);
    if (failed.rows.length === 0) return { replayed: 0 };
    const rows = await tx
      .insert(webhookDeliveries)
      .values(
        failed.rows.map((f) => ({
          storeId,
          subscriptionId,
          eventId: f.event_id,
          topic: f.topic,
          payload: f.payload,
          replayOf: f.id,
        })),
      )
      .returning({ id: webhookDeliveries.id });
    await enqueueEvent(tx, {
      storeId,
      type: "webhook.replay_requested",
      payload: { deliveryIds: rows.map((r) => r.id) },
    });
    await writeAudit(tx, actor, {
      storeId,
      action: "webhook.replayed_failed",
      resourceType: "webhook",
      resourceId: subscriptionId,
      metadata: { count: rows.length },
    });
    return { replayed: rows.length };
  });
}

/** Sends a signed `webhook/test` ping straight away (synchronous, for the settings page). */
export async function testWebhook(
  deps: CoreDeps,
  storeId: string,
  id: string,
  fetchImpl: typeof fetch = fetch,
) {
  const sub = await getSub(deps.db, storeId, id);
  const { secret } = openJson<{ secret: string }>(sub.secret, secretAad(storeId, id), deps.keyring);
  const body = JSON.stringify({ id: uuidv7(), topic: "webhook/test", createdAt: now(deps).toISOString() });
  try {
    await assertUrl(deps, sub.url);
    const res = await fetchImpl(sub.url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "x-shopkit-topic": "webhook/test",
        "x-shopkit-signature": signWebhook(secret, body, Math.floor(Date.now() / 1000)),
      },
      body,
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, status: null, error: err instanceof Error ? err.message : String(err) };
  }
}
