import { metrics } from "@shopkit/core";
import { outboxEvents, sql } from "@shopkit/db";
import { safeEqual } from "@shopkit/crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Config } from "../config.js";
import type { AppDeps } from "../deps.js";

/**
 * Probes and metrics. `/api/health` + `/api/ready` (through Caddy) and the Kubernetes-style
 * `/healthz` (process up) + `/readyz` (Postgres and Redis reachable) on the service port, plus
 * Prometheus `/metrics` (not routed by Caddy; optional METRICS_TOKEN bearer).
 */
export const healthRoutes: FastifyPluginAsyncZod<{ deps: AppDeps; config: Config }> = async (app, { deps }) => {
  const ok = z.object({ ok: z.boolean() });
  const ready = async () => {
    try {
      await deps.db.execute(sql`select 1`);
      await deps.redis.ping();
      return true;
    } catch {
      return false;
    }
  };

  app.get("/health", { schema: { hide: true, response: { 200: z.object({ ok: z.literal(true) }) } } }, async () => ({ ok: true as const }));
  app.get("/ready", { schema: { hide: true, response: { 200: ok, 503: ok } } }, async (_req, reply) => ((await ready()) ? { ok: true } : reply.status(503).send({ ok: false })));

  const outboxLag = metrics.gauge("shopkit_outbox_oldest_pending_seconds", "Age of the oldest undispatched outbox event.");
  const outboxPending = metrics.gauge("shopkit_outbox_pending", "Undispatched outbox events.");
  metrics.collect(async () => {
    const { rows } = await deps.db.execute<{ n: number; age: number | null }>(
      sql`select count(*)::int as n, extract(epoch from now() - min(created_at))::float as age from ${outboxEvents} where dispatched_at is null`,
    );
    outboxPending.set({}, rows[0]?.n ?? 0);
    outboxLag.set({}, rows[0]?.age ?? 0);
  });
};

/** Root-level probes and metrics (no /api prefix): /healthz, /readyz, /metrics. */
export const rootProbeRoutes: FastifyPluginAsyncZod<{ deps: AppDeps; config: Config }> = async (app, { deps, config }) => {
  app.get("/healthz", { schema: { hide: true } }, async () => ({ ok: true }));
  app.get("/readyz", { schema: { hide: true } }, async (_req, reply) => {
    try {
      await deps.db.execute(sql`select 1`);
      await deps.redis.ping();
      return { ok: true };
    } catch {
      return reply.status(503).send({ ok: false });
    }
  });
  app.get("/metrics", { schema: { hide: true } }, async (req, reply) => {
    if (config.METRICS_TOKEN) {
      const h = req.headers.authorization ?? "";
      if (!safeEqual(h, `Bearer ${config.METRICS_TOKEN}`)) return reply.status(401).send("unauthorized\n");
    }
    return reply.type("text/plain; version=0.0.4; charset=utf-8").send(await metrics.render());
  });
};
