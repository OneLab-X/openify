import {
  API_KEY_SCOPES,
  apiKeyInput,
  createApiKey,
  createWebhook,
  deleteWebhook,
  deliveryQuery,
  listApiKeys,
  listDeliveries,
  listWebhooks,
  replayDelivery,
  replayFailedDeliveries,
  revokeApiKey,
  rotateWebhookSecret,
  testWebhook,
  updateWebhook,
  WEBHOOK_TOPICS,
  webhookInput,
  shopifyImportInput,
  startShopifyImport,
  startWooCommerceImport,
  saveTranslations,
  loadTranslations,
  translationInput,
  TRANSLATABLE_FIELDS,
  enqueueEvent,
  BACKUP_FILES,
  getBackupConfig,
  listBackups,
  readBackupFile,
  requestBackup,
  historicalOrderInput,
  importHistoricalOrder,
  importMediaFromUrl,
  AppError,
} from "@shopkit/core";
import { and, collections, eq, products } from "@shopkit/db";
import { jobSchema } from "../schemas-catalog.js";
import { readUpload } from "./uploads.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { actorOf, requireStaff } from "../plugins/auth.js";
import { errorResponses, okBody } from "../schemas.js";

const tags = ["admin"];
const idParams = z.object({ id: z.uuid() });

const apiKeyView = z
  .object({
    id: z.uuid(),
    name: z.string(),
    prefix: z.string(),
    scopes: z.array(z.string()),
    rateLimitPerMinute: z.number().int(),
    createdBy: z.uuid().nullable(),
    lastUsedAt: z.date().nullable(),
    lastUsedIp: z.string().nullable(),
    expiresAt: z.date().nullable(),
    revokedAt: z.date().nullable(),
    createdAt: z.date(),
  })
  .meta({ id: "ApiKey" });

const webhookView = z
  .object({
    id: z.uuid(),
    url: z.string(),
    topics: z.array(z.string()),
    description: z.string().nullable(),
    enabled: z.boolean(),
    disabledAt: z.date().nullable(),
    disabledReason: z.string().nullable(),
    consecutiveFailures: z.number().int(),
    appInstallationId: z.uuid().nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .meta({ id: "WebhookSubscription" });

const deliveryView = z
  .object({
    id: z.uuid(),
    subscriptionId: z.uuid(),
    eventId: z.uuid(),
    topic: z.string(),
    payload: z.record(z.string(), z.unknown()),
    status: z.enum(["pending", "success", "failed"]),
    attempts: z.number().int(),
    responseStatus: z.number().int().nullable(),
    responseBody: z.string().nullable(),
    error: z.string().nullable(),
    durationMs: z.number().int().nullable(),
    lastAttemptAt: z.date().nullable(),
    deliveredAt: z.date().nullable(),
    replayOf: z.uuid().nullable(),
    createdAt: z.date(),
  })
  .meta({ id: "WebhookDelivery" });

/** Phase 6 platform settings: API keys, outgoing webhooks, apps, backups, importers. */
export const platformRoutes: FastifyPluginAsyncZod<{ deps: AppDeps }> = async (app, { deps }) => {
  app.get(
    "/api-keys",
    { onRequest: requireStaff(deps, "settings:api"), schema: { tags, operationId: "listApiKeys", response: { 200: z.object({ keys: z.array(apiKeyView), scopes: z.array(z.string()) }) } } },
    async (req) => ({ keys: await listApiKeys(deps, req.staff!.storeId), scopes: [...API_KEY_SCOPES] }),
  );

  app.post(
    "/api-keys",
    {
      onRequest: requireStaff(deps, "settings:api"),
      schema: { tags, operationId: "createApiKey", body: apiKeyInput, response: { 200: z.object({ key: z.string(), apiKey: apiKeyView }), ...errorResponses } },
    },
    (req) => createApiKey(deps, { ...actorOf(req), permissions: req.staff!.permissions }, req.staff!.storeId, req.body),
  );

  app.delete(
    "/api-keys/:id",
    { onRequest: requireStaff(deps, "settings:api"), schema: { tags, operationId: "revokeApiKey", params: idParams, response: { 200: okBody, ...errorResponses } } },
    async (req) => {
      await revokeApiKey(deps, actorOf(req), req.staff!.storeId, req.params.id);
      return { ok: true as const };
    },
  );

  // ── Outgoing webhooks ──────────────────────────────────────────────────────
  app.get(
    "/webhooks",
    {
      onRequest: requireStaff(deps, "settings:api"),
      schema: { tags, operationId: "listWebhooks", response: { 200: z.object({ webhooks: z.array(webhookView), topics: z.array(z.string()) }) } },
    },
    async (req) => ({ webhooks: await listWebhooks(deps, req.staff!.storeId), topics: [...WEBHOOK_TOPICS] }),
  );

  app.post(
    "/webhooks",
    {
      onRequest: requireStaff(deps, "settings:api"),
      schema: { tags, operationId: "createWebhook", body: webhookInput, response: { 200: z.object({ webhook: webhookView, secret: z.string() }), ...errorResponses } },
    },
    (req) => createWebhook(deps, actorOf(req), req.staff!.storeId, req.body),
  );

  app.put(
    "/webhooks/:id",
    {
      onRequest: requireStaff(deps, "settings:api"),
      schema: { tags, operationId: "updateWebhook", params: idParams, body: webhookInput, response: { 200: webhookView, ...errorResponses } },
    },
    (req) => updateWebhook(deps, actorOf(req), req.staff!.storeId, req.params.id, req.body),
  );

  app.delete(
    "/webhooks/:id",
    { onRequest: requireStaff(deps, "settings:api"), schema: { tags, operationId: "deleteWebhook", params: idParams, response: { 200: okBody, ...errorResponses } } },
    async (req) => {
      await deleteWebhook(deps, actorOf(req), req.staff!.storeId, req.params.id);
      return { ok: true as const };
    },
  );

  app.post(
    "/webhooks/:id/rotate-secret",
    { onRequest: requireStaff(deps, "settings:api"), schema: { tags, operationId: "rotateWebhookSecret", params: idParams, response: { 200: z.object({ secret: z.string() }), ...errorResponses } } },
    (req) => rotateWebhookSecret(deps, actorOf(req), req.staff!.storeId, req.params.id),
  );

  app.post(
    "/webhooks/:id/test",
    {
      onRequest: requireStaff(deps, "settings:api"),
      schema: { tags, operationId: "testWebhook", params: idParams, response: { 200: z.object({ ok: z.boolean(), status: z.number().int().nullable(), error: z.string().optional() }), ...errorResponses } },
    },
    (req) => testWebhook(deps, req.staff!.storeId, req.params.id),
  );

  app.post(
    "/webhooks/:id/replay-failed",
    { onRequest: requireStaff(deps, "settings:api"), schema: { tags, operationId: "replayFailedWebhooks", params: idParams, response: { 200: z.object({ replayed: z.number().int() }), ...errorResponses } } },
    (req) => replayFailedDeliveries(deps, actorOf(req), req.staff!.storeId, req.params.id),
  );

  app.get(
    "/webhook-deliveries",
    {
      onRequest: requireStaff(deps, "settings:api"),
      schema: { tags, operationId: "listWebhookDeliveries", querystring: deliveryQuery, response: { 200: z.object({ items: z.array(deliveryView), nextCursor: z.uuid().nullable() }) } },
    },
    (req) => listDeliveries(deps, req.staff!.storeId, req.query),
  );

  app.post(
    "/webhook-deliveries/:id/replay",
    { onRequest: requireStaff(deps, "settings:api"), schema: { tags, operationId: "replayWebhookDelivery", params: idParams, response: { 200: z.object({ deliveryId: z.uuid() }), ...errorResponses } } },
    (req) => replayDelivery(deps, actorOf(req), req.staff!.storeId, req.params.id),
  );

  // ── Importers (background jobs; progress via GET /jobs/:id) ────────────────
  app.post(
    "/imports/shopify",
    {
      onRequest: requireStaff(deps, "settings:imports"),
      schema: { tags, operationId: "startShopifyImport", body: shopifyImportInput, response: { 200: jobSchema, ...errorResponses } },
    },
    (req) => startShopifyImport(deps, actorOf(req), req.staff!.storeId, req.body),
  );

  app.post(
    "/imports/woocommerce",
    { onRequest: requireStaff(deps, "settings:imports"), schema: { tags, operationId: "startWooCommerceImport", consumes: ["multipart/form-data"], response: { 200: jobSchema, ...errorResponses } } },
    async (req) => startWooCommerceImport(deps, actorOf(req), req.staff!.storeId, await readUpload(req, "The CSV must be 20 MB or smaller")),
  );

  // ── Translations (markets groundwork) ──────────────────────────────────────
  const translationParams = z.object({ locale: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/), resourceType: z.enum(["product", "collection", "page", "theme"]), resourceId: z.string().min(1).max(100) });
  app.get(
    "/translations/:locale/:resourceType/:resourceId",
    {
      onRequest: requireStaff(deps, "content:write"),
      schema: { tags, operationId: "getTranslations", params: translationParams, response: { 200: z.object({ fields: z.record(z.string(), z.string()), translatable: z.array(z.string()) }) } },
    },
    async (req) => ({
      fields: (await loadTranslations(deps.db, req.staff!.storeId, req.params.locale, req.params.resourceType, [req.params.resourceId])).get(req.params.resourceId) ?? {},
      translatable: [...TRANSLATABLE_FIELDS[req.params.resourceType]],
    }),
  );
  app.put(
    "/translations/:locale/:resourceType/:resourceId",
    {
      onRequest: requireStaff(deps, "content:write"),
      schema: { tags, operationId: "saveTranslations", params: translationParams, body: translationInput, response: { 200: z.object({ fields: z.record(z.string(), z.string()) }), ...errorResponses } },
    },
    async (req) => {
      const fields = await saveTranslations(deps, actorOf(req), req.staff!.storeId, req.params.locale, req.params.resourceType, req.params.resourceId, req.body);
      await enqueueEvent(deps.db, { storeId: req.staff!.storeId, type: "translation.updated" });
      return { fields };
    },
  );

  // ── Backups ────────────────────────────────────────────────────────────────
  const backupView = z
    .object({
      id: z.uuid(),
      trigger: z.string(),
      status: z.enum(["running", "completed", "failed"]),
      storageProvider: z.string(),
      prefix: z.string(),
      dbBytes: z.number().nullable(),
      mediaCount: z.number().int().nullable(),
      mediaCopied: z.number().int().nullable(),
      fingerprint: z.string().nullable(),
      error: z.string().nullable(),
      startedAt: z.date(),
      finishedAt: z.date().nullable(),
      createdAt: z.date(),
    })
    .meta({ id: "Backup" });
  app.get(
    "/backups",
    {
      onRequest: requireStaff(deps, "settings:backups"),
      schema: {
        tags,
        operationId: "listBackups",
        response: { 200: z.object({ backups: z.array(backupView), config: z.object({ enabled: z.boolean(), intervalHours: z.number().int(), retain: z.number().int() }) }) },
      },
    },
    async (req) => {
      const rows = await listBackups(deps, req.staff!.storeId);
      return { backups: rows.map(({ storeId: _s, ...b }) => b), config: await getBackupConfig(deps, req.staff!.storeId) };
    },
  );
  app.post(
    "/backups",
    { onRequest: requireStaff(deps, "settings:backups"), schema: { tags, operationId: "startBackup", response: { 200: backupView, ...errorResponses } } },
    async (req) => {
      const { storeId: _s, ...b } = await requestBackup(deps, actorOf(req), req.staff!.storeId, "manual");
      return b;
    },
  );
  app.get(
    "/backups/:id/files/:file",
    { onRequest: requireStaff(deps, "settings:backups"), schema: { tags, operationId: "downloadBackupFile", params: z.object({ id: z.uuid(), file: z.enum(BACKUP_FILES) }) } },
    async (req, reply) => {
      const obj = await readBackupFile(deps, req.staff!.storeId, req.params.id, req.params.file);
      reply.header("content-disposition", `attachment; filename="shopkit-${req.params.id}-${req.params.file}"`).type(req.params.file.endsWith(".json") ? "application/json" : "application/octet-stream");
      return reply.send(obj.body);
    },
  );

  // ── Migration helpers (used by importers and scripts/migrate-pls.mjs through /api/admin/v1) ──
  app.post(
    "/imports/orders",
    {
      onRequest: requireStaff(deps, "orders:write"),
      schema: {
        tags,
        operationId: "importHistoricalOrder",
        description: "Imports a past order as-is (no emails, stock or webhooks). Idempotent per (source, externalId).",
        body: historicalOrderInput.extend({ source: z.string().regex(/^[a-z0-9_-]{1,40}$/) }),
        response: { 200: z.object({ id: z.uuid(), created: z.boolean() }), ...errorResponses },
      },
    },
    (req) => {
      const { source, ...order } = req.body;
      return importHistoricalOrder(deps, req.staff!.storeId, source, order);
    },
  );
  app.post(
    "/media/import-url",
    {
      onRequest: requireStaff(deps, "products:write"),
      schema: { tags, operationId: "importMediaFromUrl", body: z.object({ url: z.url().max(2000), alt: z.string().max(500).nullish() }), response: { 200: z.object({ id: z.uuid() }), ...errorResponses } },
    },
    async (req) => ({ id: await importMediaFromUrl(deps, actorOf(req), req.staff!.storeId, req.body.url, { alt: req.body.alt ?? null, allowPrivate: deps.allowPrivateUrls ?? false }) }),
  );
  app.get(
    "/lookup/:resource/:handle",
    {
      onRequest: requireStaff(deps, "products:read"),
      schema: { tags, operationId: "lookupByHandle", params: z.object({ resource: z.enum(["products", "collections"]), handle: z.string().max(255) }), response: { 200: z.object({ id: z.uuid() }), ...errorResponses } },
    },
    async (req) => {
      const sid = req.staff!.storeId;
      const h = req.params.handle.toLowerCase();
      const [row] =
        req.params.resource === "products"
          ? await deps.db.select({ id: products.id }).from(products).where(and(eq(products.storeId, sid), eq(products.handle, h)))
          : await deps.db.select({ id: collections.id }).from(collections).where(and(eq(collections.storeId, sid), eq(collections.handle, h)));
      if (!row) throw new AppError("not_found", "Not found");
      return row;
    },
  );
};
