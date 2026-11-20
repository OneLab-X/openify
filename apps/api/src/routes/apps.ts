import { verifySessionToken, type AppSessionClaims } from "@shopkit/app-sdk";
import { AppError, appSecret, getInstallStore, installApp, listApps, listAppSections, openAppPage, renderAppSection, uninstallApp } from "@shopkit/core";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { actorOf, requireStaff } from "../plugins/auth.js";
import { errorResponses, okBody } from "../schemas.js";

const tags = ["admin"];
const keyParams = z.object({ key: z.string().regex(/^[a-z0-9-]+$/) });

const appListing = z
  .object({
    key: z.string(),
    name: z.string(),
    version: z.string(),
    description: z.string().nullable(),
    author: z.string().nullable(),
    permissions: z.array(z.string()),
    capabilities: z.object({
      providers: z.array(z.object({ kind: z.string(), id: z.string(), displayName: z.string() })),
      adminPages: z.array(z.object({ slug: z.string(), title: z.string(), external: z.boolean() })),
      storefrontSections: z.array(z.object({ type: z.string(), name: z.string() })),
      webhookTopics: z.array(z.string()),
      routes: z.array(z.object({ method: z.string(), path: z.string(), public: z.boolean() })),
    }),
    available: z.boolean(),
    installed: z.boolean(),
    installedVersion: z.string().nullable(),
    installedAt: z.date().nullable(),
  })
  .meta({ id: "AppListing" });

/** Admin → Apps: list, install (owner approves permissions), uninstall, open admin pages. */
export const appAdminRoutes: FastifyPluginAsyncZod<{ deps: AppDeps }> = async (app, { deps }) => {
  app.get(
    "/apps",
    {
      onRequest: requireStaff(deps, "settings:apps"),
      schema: { tags, operationId: "listApps", response: { 200: z.object({ apps: z.array(appListing), errors: z.array(z.object({ source: z.string(), error: z.string() })) }) } },
    },
    async (req) => ({ apps: await listApps(deps, req.staff!.storeId), errors: deps.apps?.errors ?? [] }),
  );

  app.post(
    "/apps/:key/install",
    {
      onRequest: requireStaff(deps, "settings:apps"),
      schema: { tags, operationId: "installApp", params: keyParams, body: z.object({ permissions: z.array(z.string()) }), response: { 200: z.object({ appSecret: z.string() }), ...errorResponses } },
    },
    (req) => installApp(deps, { ...actorOf(req), permissions: req.staff!.permissions }, req.staff!.storeId, req.params.key, req.body.permissions),
  );

  app.post(
    "/apps/:key/uninstall",
    { onRequest: requireStaff(deps, "settings:apps"), schema: { tags, operationId: "uninstallApp", params: keyParams, response: { 200: okBody, ...errorResponses } } },
    async (req) => {
      await uninstallApp(deps, actorOf(req), req.staff!.storeId, req.params.key);
      return { ok: true as const };
    },
  );

  // Installed apps' admin pages, for the sidebar (any signed-in staff member).
  app.get(
    "/app-pages",
    {
      onRequest: requireStaff(deps),
      schema: { tags, operationId: "listAppPages", response: { 200: z.object({ pages: z.array(z.object({ app: z.string(), appName: z.string(), slug: z.string(), title: z.string() })) }) } },
    },
    async (req) => {
      const installed = (await listApps(deps, req.staff!.storeId)).filter((a) => a.installed && a.available);
      return { pages: installed.flatMap((a) => a.capabilities.adminPages.map((p) => ({ app: a.key, appName: a.name, slug: p.slug, title: p.title }))) };
    },
  );

  app.post(
    "/apps/:key/pages/:slug/session",
    {
      onRequest: requireStaff(deps),
      schema: { tags, operationId: "openAppPage", params: keyParams.extend({ slug: z.string() }), response: { 200: z.object({ src: z.string(), title: z.string() }), ...errorResponses } },
    },
    async (req) => {
      if (req.staff!.apiKeyId) throw new AppError("forbidden", "Not available to API keys");
      const { src, title } = await openAppPage(deps, req.staff!.storeId, req.params.key, req.params.slug, req.staff!.id);
      return { src, title };
    },
  );
};

const PAGE_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; frame-ancestors 'self'; form-action 'self'";

function send(reply: FastifyReply, status: number, body: unknown, headers: Record<string, string> = {}) {
  reply.status(status);
  for (const [k, v] of Object.entries(headers)) {
    // Apps may not loosen framing or set cookies on the shop's origin.
    if (/^(set-cookie|content-security-policy|x-frame-options)$/i.test(k)) continue;
    reply.header(k, v);
  }
  if (typeof body === "string") {
    if (!reply.hasHeader("content-type")) reply.type("text/html; charset=utf-8");
    return reply.send(body);
  }
  return reply.send(body ?? null);
}

/**
 * App runtime under /api/apps/<id>: in-process admin pages (iframe, session token in the query) and
 * app routes (`/r/*`; non-public routes need `Authorization: Bearer <session token>` or `?session=`).
 */
export const appRuntimeRoutes: FastifyPluginAsyncZod<{ deps: AppDeps }> = async (app, { deps }) => {
  async function storeId() {
    const store = await getInstallStore(deps.db);
    if (!store || store.status !== "active") throw new AppError("setup_required", "This shop is not open yet");
    return store.id;
  }
  async function session(key: string, token: string | undefined): Promise<AppSessionClaims | null> {
    if (!token) return null;
    const id = await storeId();
    const claims = verifySessionToken(token, await appSecret(deps, id, key), { audience: key });
    return claims && claims.store === id ? claims : null;
  }

  app.get(
    "/:key/admin/:slug",
    { schema: { hide: true, params: keyParams.extend({ slug: z.string() }), querystring: z.record(z.string(), z.string()) } },
    async (req, reply) => {
      const claims = await session(req.params.key, req.query.session);
      if (!claims) throw new AppError("unauthorized", "Open this page from the admin");
      const page = deps.apps?.get(req.params.key)?.definition.adminPages?.find((p) => p.slug === req.params.slug && p.render);
      if (!page?.render) throw new AppError("not_found", "Page not found");
      const ctx = await deps.apps!.context(deps, claims.store, req.params.key);
      const html = await page.render({ ...ctx, session: claims, query: req.query });
      return send(reply.header("content-security-policy", PAGE_CSP).header("cache-control", "no-store"), 200, html);
    },
  );

  app.route({
    method: ["GET", "POST"],
    url: "/:key/r/*",
    schema: { hide: true },
    handler: async (req, reply) => {
      const { key, "*": rest } = req.params as { key: string; "*": string };
      const def = deps.apps?.get(key)?.definition;
      const path = `/${rest ?? ""}`;
      const route = def?.routes?.find((r) => r.method === req.method && r.path === path);
      if (!route) throw new AppError("not_found", "Route not found");
      const id = await storeId();
      const auth = req.headers.authorization;
      const query = Object.fromEntries(Object.entries((req.query ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
      const token = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : query.session;
      const claims = await session(key, token);
      if (!route.public && !claims) throw new AppError("unauthorized", "Session token required");
      const ctx = await deps.apps!.context(deps, id, key);
      const res = await route.handler({ method: req.method, path, query, headers: req.headers, body: req.body ?? null, session: claims }, ctx);
      reply.header("content-security-policy", PAGE_CSP);
      return send(reply, res.status ?? 200, res.body, res.headers);
    },
  });
};

/** Storefront: sections offered by installed apps, rendered and sanitised server-side. */
export const appStorefrontRoutes: FastifyPluginAsyncZod<{ deps: AppDeps }> = async (app, { deps }) => {
  async function storeId() {
    const store = await getInstallStore(deps.db);
    if (!store || store.status !== "active") throw new AppError("setup_required", "This shop is not open yet");
    return store.id;
  }
  app.get(
    "/app-sections",
    { schema: { tags: ["storefront"], operationId: "listAppSections", response: { 200: z.object({ sections: z.array(z.object({ app: z.string(), type: z.string(), name: z.string() })) }) } } },
    async () => ({ sections: await listAppSections(deps, await storeId()) }),
  );
  app.get(
    "/app-sections/:app/:type",
    {
      schema: {
        tags: ["storefront"],
        operationId: "renderAppSection",
        params: z.object({ app: z.string(), type: z.string() }),
        querystring: z.object({ settings: z.string().max(4000).optional() }),
        response: { 200: z.object({ html: z.string() }), ...errorResponses },
      },
    },
    async (req, reply) => {
      let settings: Record<string, unknown>;
      try {
        settings = req.query.settings ? (JSON.parse(req.query.settings) as Record<string, unknown>) : {};
      } catch {
        throw new AppError("bad_request", "settings must be JSON");
      }
      reply.header("cache-control", "public, max-age=30, stale-while-revalidate=300");
      return { html: await renderAppSection(deps, await storeId(), req.params.app, req.params.type, settings) };
    },
  );
};
