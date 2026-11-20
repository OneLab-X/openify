import { API_KEY_SCOPES, apiKeyInput, createApiKey, listApiKeys, revokeApiKey } from "@shopkit/core";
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
};
