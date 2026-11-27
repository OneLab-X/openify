import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { randomUUID } from "node:crypto";
import { API_KEY_PATTERN, apiKeyRateLimit, MAX_UPLOAD_BYTES, metrics } from "@shopkit/core";
import { trace } from "@opentelemetry/api";
import { safeEqual } from "@shopkit/crypto";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { jsonSchemaTransform, jsonSchemaTransformObject, serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import type { Config } from "./config.js";
import type { AppDeps } from "./deps.js";
import { registerErrorHandler } from "./plugins/errors.js";
import { rewriteVersionedUrl } from "./plugins/auth.js";
import { publicSpec } from "./public-spec.js";
import { platformRoutes } from "./routes/platform.js";
import { appAdminRoutes, appRuntimeRoutes, appStorefrontRoutes } from "./routes/apps.js";
import { adminRoutes } from "./routes/admin.js";
import { authRoutes } from "./routes/auth.js";
import { catalogRoutes } from "./routes/catalog.js";
import { healthRoutes, rootProbeRoutes } from "./routes/health.js";
import { mediaRoutes } from "./routes/media.js";
import { setupRoutes } from "./routes/setup.js";
import { storefrontRoutes } from "./routes/storefront.js";
import { storefrontCommerceRoutes } from "./routes/storefront-commerce.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { commerceRoutes } from "./routes/commerce.js";
import { inviteRoutes, operationsRoutes } from "./routes/operations.js";
import { contentAdminRoutes, contentStorefrontRoutes } from "./routes/content.js";

export interface BuildOptions {
  logger?: FastifyBaseLogger;
  /** Swagger UI is skipped in tests and when emitting the spec. */
  docsUi?: boolean;
}

export async function buildApp(deps: AppDeps, config: Config, opts: BuildOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    ...(opts.logger ? { loggerInstance: opts.logger } : { logger: false }),
    trustProxy: config.TRUST_PROXY,
    bodyLimit: 1024 * 1024,
    // Request ids: honour a sane upstream X-Request-Id (Caddy, load balancer), else mint one.
    requestIdHeader: false,
    genReqId: (req) => {
      const h = req.headers["x-request-id"];
      return typeof h === "string" && /^[A-Za-z0-9._:-]{8,128}$/.test(h) ? h : randomUUID();
    },
    // `/api/admin/v1/*` (the public, versioned Admin API) is served by the admin routes.
    rewriteUrl: (raw) => rewriteVersionedUrl(raw as never),
  }).withTypeProvider<ZodTypeProvider>();

  // HTTP metrics (Prometheus) and the request id echoed back; spans named after the route.
  const httpRequests = metrics.counter("shopkit_http_requests_total", "HTTP requests by method, route and status.");
  const httpDuration = metrics.histogram("shopkit_http_request_duration_seconds", "HTTP request duration by method and route.");
  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-request-id", req.id);
    const span = trace.getActiveSpan();
    if (span && req.routeOptions.url) span.updateName(`${req.method} ${req.routeOptions.url}`);
  });
  app.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions.url ?? "unmatched";
    if (route === "/metrics") return;
    const labels = { method: req.method, route, status: reply.statusCode };
    httpRequests.inc(labels);
    httpDuration.observe({ method: req.method, route }, reply.elapsedTime / 1000);
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandler(app);

  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5 } });
  // Per-key limits are looked up by key prefix and cached briefly in this process.
  const keyLimits = new Map<string, { limit: number; at: number }>();
  const limitFor = async (prefix: string) => {
    const hit = keyLimits.get(prefix);
    if (hit && Date.now() - hit.at < 60_000) return hit.limit;
    const limit = (await apiKeyRateLimit(deps, prefix).catch(() => null)) ?? 60;
    keyLimits.set(prefix, { limit, at: Date.now() });
    return limit;
  };
  await app.register(rateLimit, {
    global: true,
    // Per IP for browsers and the storefront; per key for Admin API keys (SPEC §10).
    keyGenerator: (req) => {
      const auth = req.headers.authorization;
      const m = typeof auth === "string" && auth.startsWith("Bearer ") ? API_KEY_PATTERN.exec(auth.slice(7).trim()) : null;
      return m ? `key:${m[1]}` : req.ip;
    },
    max: async (_req, key) => (key.startsWith("key:") ? limitFor(key.slice(4)) : config.RATE_LIMIT_PER_IP),
    timeWindow: "1 minute",
    redis: deps.redis,
    nameSpace: "sk:rl:",
    skipOnError: true,
    // Health checks, and the storefront's server-side rendering (one container IP for every
    // shopper) when it proves itself with the shared REVALIDATE_SECRET.
    allowList: (req) => {
      if (req.url === "/api/health" || req.url === "/api/ready" || req.url === "/healthz" || req.url === "/readyz" || req.url === "/metrics") return true;
      const internal = req.headers["x-shopkit-internal"];
      return !!config.REVALIDATE_SECRET && typeof internal === "string" && safeEqual(internal, config.REVALIDATE_SECRET);
    },
  });

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "Shopkit API", version: "0.1.0", description: "Setup, Admin and Storefront APIs" },
      servers: [{ url: "/" }],
      tags: [{ name: "setup" }, { name: "auth" }, { name: "admin" }, { name: "storefront" }, { name: "webhooks" }],
    },
    transform: jsonSchemaTransform,
    transformObject: jsonSchemaTransformObject,
  });
  if (opts.docsUi !== false) {
    await app.register(swaggerUi, { routePrefix: "/api/docs", transformSpecification: (spec) => publicSpec(spec as never) as never });
  }
  app.get("/api/openapi.json", { schema: { hide: true } }, () => publicSpec(app.swagger() as never));

  await app.register(healthRoutes, { prefix: "/api", deps, config });
  await app.register(rootProbeRoutes, { deps, config });
  await app.register(setupRoutes, { prefix: "/api/setup", deps, config });
  await app.register(authRoutes, { prefix: "/api/admin/auth", deps, config });
  await app.register(adminRoutes, { prefix: "/api/admin", deps });
  await app.register(catalogRoutes, { prefix: "/api/admin", deps });
  await app.register(commerceRoutes, { prefix: "/api/admin", deps });
  await app.register(operationsRoutes, { prefix: "/api/admin", deps });
  await app.register(inviteRoutes, { prefix: "/api/admin/auth", deps });
  await app.register(contentAdminRoutes, { prefix: "/api/admin", deps });
  await app.register(contentStorefrontRoutes, { prefix: "/api/storefront", deps });
  await app.register(storefrontRoutes, { prefix: "/api/storefront", deps });
  await app.register(storefrontCommerceRoutes, { prefix: "/api/storefront", deps, config });
  await app.register(webhookRoutes, { prefix: "/api/webhooks", deps });
  await app.register(platformRoutes, { prefix: "/api/admin", deps });
  await app.register(appAdminRoutes, { prefix: "/api/admin", deps });
  await app.register(appRuntimeRoutes, { prefix: "/api/apps", deps });
  await app.register(appStorefrontRoutes, { prefix: "/api/storefront", deps });

  if (deps.apps) {
    // App server code calls the public Admin API in-process with its own scoped key.
    deps.apps.setRequester(async (key, method, path, body) => {
      const res = await app.inject({ method: method as "GET", url: `/api/admin/v1${path}`, headers: { authorization: `Bearer ${key}` }, ...(body === undefined ? {} : { payload: body as never }) });
      let data: unknown = res.body;
      try {
        data = res.json();
      } catch {
        // not JSON
      }
      return { status: res.statusCode, data };
    });
    // Other replicas may have installed/uninstalled an app: refresh provider registrations every 30 s.
    app.addHook("onRequest", async () => {
      await deps.apps!.sync(deps, { maxAgeMs: 30_000 }).catch(() => undefined);
    });
  }
  await app.register(mediaRoutes, { deps });

  return app;
}
