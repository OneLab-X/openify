import { createServer } from "node:http";
import { activeTraceId, metrics } from "@shopkit/core";
import { sql } from "@shopkit/db";
import { pino } from "pino";
import { loadWorkerConfig } from "./config.js";
import { createRuntime } from "./runtime.js";

const config = loadWorkerConfig();
const logger = pino({
  level: config.LOG_LEVEL,
  redact: { paths: ["*.password", "*.secret", "*.secrets", "*.apiKey", "*.token", "*.keySecret", "*.accessToken"], censor: "[redacted]" },
  mixin() {
    const traceId = activeTraceId();
    return traceId ? { traceId } : {};
  },
});
const rt = createRuntime(config, logger);
await rt.loadApps().catch((err: unknown) => logger.error({ err }, "could not load apps"));

let healthy = true;
let stopping = false;
async function loop() {
  while (!stopping) {
    try {
      // Drain while there is work, then wait for the next tick.
      while (!stopping && (await rt.dispatchOnce()) > 0);
      healthy = true;
    } catch (err) {
      healthy = false;
      logger.error({ err }, "outbox dispatch failed");
    }
    await new Promise((r) => setTimeout(r, config.OUTBOX_INTERVAL_MS));
  }
}
const running = loop();
rt.scheduleRecurring().catch((err: unknown) => logger.error({ err }, "could not schedule recurring jobs"));

/** /healthz (dispatch loop alive), /readyz (Postgres + Redis), /metrics (Prometheus). `/` = /healthz. */
const health = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (path === "/metrics") {
    void metrics.render().then((text) => res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" }).end(text));
    return;
  }
  if (path === "/readyz") {
    void Promise.all([rt.deps.db.execute(sql`select 1`), rt.deps.redis.ping()])
      .then(() => json(200, { ok: true }))
      .catch(() => json(503, { ok: false }));
    return;
  }
  json(healthy ? 200 : 503, { ok: healthy });
}).listen(config.HEALTH_PORT);
logger.info({ port: config.HEALTH_PORT }, "worker started");

async function shutdown(signal: string) {
  logger.info({ signal }, "worker shutting down");
  stopping = true;
  await running;
  health.close();
  await rt.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
