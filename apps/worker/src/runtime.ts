import { join, resolve } from "node:path";
import {
  deleteStoredObjects,
  deliverEmail,
  dispatchOutbox,
  emailJob,
  getInstallStore,
  meiliSearch,
  releaseExpiredReservation,
  scanAbandonedCheckouts,
  sweepExpiredReservations,
  processMedia,
  routeOutboxEvent,
  rollupRecentAnalytics,
  pruneAnalyticsEvents,
  sendServerAnalyticsEvent,
  runJob,
  AppHost,
  deliverWebhook,
  fanOutWebhooks,
  runBackup,
  scheduleDueBackup,
  WEBHOOK_ATTEMPTS,
  WEBHOOK_BACKOFF_MS,
  metrics,
  withJobSpan,
  type CoreDeps,
  type Logger,
  type OutboxEvent,
  QUEUES,
  type QueueName,
} from "@shopkit/core";
import { loadKeyring } from "@shopkit/crypto";
import { createDb } from "@shopkit/db";
import { createDefaultRegistry } from "@shopkit/providers";
import { Queue, Worker, type Job, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";
import type { WorkerConfig } from "./config.js";

/** Retry policy for every job (SPEC §13): exponential backoff, kept in the failed set (dead letter) after 8 tries. */
export const JOB_OPTIONS: JobsOptions = {
  attempts: 8,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: { age: 7 * 24 * 3600, count: 5_000 },
  removeOnFail: false,
};

/** Outgoing webhook deliveries retry longer, so a receiver outage of a few hours loses nothing. */
export const webhookJobOptions = (backoffMs = WEBHOOK_BACKOFF_MS): JobsOptions => ({ ...JOB_OPTIONS, attempts: WEBHOOK_ATTEMPTS, backoff: { type: "exponential", delay: backoffMs } });

export interface WorkerRuntime {
  deps: CoreDeps;
  queues: Map<QueueName, Queue>;
  workers: Worker[];
  /** Loads app packages (handlers and providers of installed apps). */
  loadApps(): Promise<void>;
  /** One dispatcher pass; returns how many events were published. */
  dispatchOnce(): Promise<number>;
  /** Registers repeatable jobs (abandoned-checkout scan + reservation sweep, analytics rollup). */
  scheduleRecurring(): Promise<void>;
  close(): Promise<void>;
}

export function createRuntime(config: WorkerConfig, logger: Logger, env: Record<string, string | undefined> = process.env): WorkerRuntime {
  const db = createDb(config.DATABASE_URL);
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
  // BullMQ workers need blocking connections without a retry cap.
  const connection = () => new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const deps: CoreDeps = {
    db: db.db,
    redis,
    keyring: loadKeyring(env),
    registry: createDefaultRegistry(),
    runtime: { publicUrl: config.PUBLIC_URL, dataDir: resolve(config.SHOPKIT_DATA_DIR), signingSecret: config.SESSION_SECRET },
    logger,
    allowPrivateUrls: config.OUTBOUND_ALLOW_PRIVATE_URLS,
    ...(config.MEILISEARCH_URL ? { search: meiliSearch(db.db, { url: config.MEILISEARCH_URL, apiKey: config.MEILISEARCH_API_KEY }) } : {}),
  };

  const queueConn = connection();
  const queues = new Map<QueueName, Queue>();
  const queue = (name: QueueName) => {
    let q = queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: queueConn, prefix: "sk", defaultJobOptions: name === "webhooks-out" ? webhookJobOptions(config.WEBHOOK_BACKOFF_MS) : name === "backups" ? { ...JOB_OPTIONS, attempts: 2, backoff: { type: "fixed", delay: 60_000 } } : JOB_OPTIONS });
      queues.set(name, q);
    }
    return q;
  };

  async function publish(events: OutboxEvent[]) {
    for (const event of events) {
      const trace = event.payload._trace;
      for (const job of await routeOutboxEvent(deps, event)) {
        // Jobs continue the trace of the request that wrote the outbox event.
        const data = trace ? { ...job.data, _trace: trace } : job.data;
        await queue(job.queue).add(job.name, data, { jobId: job.jobId, ...(job.delay ? { delay: job.delay } : {}) });
      }
    }
  }

  const jobsTotal = metrics.counter("shopkit_jobs_total", "Jobs processed by queue and outcome.");
  const jobFailures = metrics.counter("shopkit_job_failures_total", "Failed job attempts by queue.");
  const jobsDeadLettered = metrics.counter("shopkit_jobs_dead_lettered_total", "Jobs that used up their retries, by queue.");
  const jobDuration = metrics.histogram("shopkit_job_duration_seconds", "Job run time by queue.", [0.01, 0.05, 0.1, 0.5, 1, 5, 15, 60, 300]);
  const queueDepth = metrics.gauge("shopkit_queue_jobs", "Jobs per queue and state (waiting, active, delayed, failed).");

  const processors: Partial<Record<QueueName, (job: Job) => Promise<unknown>>> = {
    // Outgoing webhooks (SPEC §10): fan-out creates delivery rows, each delivery is its own job.
    "webhooks-out": async (job) => {
      if (job.name === "fanout") {
        const d = job.data as { eventId: string; storeId: string; type: string; payload: Record<string, unknown>; createdAt: string };
        const ids = await fanOutWebhooks(deps, { id: d.eventId, storeId: d.storeId, type: d.type, payload: d.payload, attempts: 0, createdAt: new Date(d.createdAt) });
        for (const id of ids) await queue("webhooks-out").add("deliver", { deliveryId: id, ...((job.data as { _trace?: unknown })._trace ? { _trace: (job.data as { _trace?: unknown })._trace } : {}) }, { jobId: `delivery-${id}` });
        return { deliveries: ids.length };
      }
      const { deliveryId } = job.data as { deliveryId: string };
      const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      return deliverWebhook(deps, deliveryId, { finalAttempt });
    },
    // Backups (SPEC §14): pg_dump + media manifest; the repeatable "check" starts scheduled ones.
    backups: async (job) => {
      if (job.name === "check") return { started: await scheduleDueBackup(deps) };
      return runBackup(deps, (job.data as { backupId: string }).backupId, { databaseUrl: config.DATABASE_URL });
    },
    email: async (job) => {
      const result = await deliverEmail(deps, emailJob.parse(job.data));
      logger.info({ jobId: job.id, status: result.status, reason: result.reason }, "email job");
      return result;
    },
    revalidate: async (job) => {
      const { tags } = job.data as { tags: string[] };
      if (!config.STOREFRONT_INTERNAL_URL || !config.REVALIDATE_SECRET) return { status: "skipped", reason: "storefront revalidation not configured" };
      const res = await fetch(`${config.STOREFRONT_INTERNAL_URL}/internal/revalidate`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-revalidate-secret": config.REVALIDATE_SECRET },
        body: JSON.stringify({ tags }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`storefront revalidate failed (${res.status})`);
      return { status: "revalidated", tags };
    },
    images: async (job) => {
      const data = job.data as { storeId: string; mediaId?: string; provider?: string; keys?: string[] };
      if (job.name === "delete") return deleteStoredObjects(deps, data.storeId, data.provider!, data.keys ?? []);
      const result = await processMedia(deps, data.mediaId!);
      logger.info({ jobId: job.id, mediaId: data.mediaId, ...result }, "image job");
      return result;
    },
    "search-index": async (job) => {
      if (!deps.search) return { status: "skipped", reason: "postgres search needs no index" };
      const { storeId, productIds } = job.data as { storeId: string; productIds: string[] };
      await deps.search.sync(storeId, productIds);
      return { status: "indexed", count: productIds.length };
    },
    imports: async (job) => {
      const result = await runJob(deps, (job.data as { jobId: string }).jobId, { allowPrivateUrls: config.IMPORT_ALLOW_PRIVATE_URLS });
      logger.info({ jobId: job.id, ...result }, "import/export job");
      return result;
    },
    "media-migration": async (job) => runJob(deps, (job.data as { jobId: string }).jobId),
    // Delayed job per unpaid order (SPEC §13 inventory-release): frees stock after the timeout.
    "inventory-release": async (job) => {
      const { storeId, orderId } = job.data as { storeId: string; orderId: string };
      const released = await releaseExpiredReservation(deps, storeId, orderId);
      return { status: released ? "released" : "kept" };
    },
    // Repeatable scan: abandoned-checkout reminders, plus a sweep for reservations whose delayed job was lost.
    "abandoned-cart": async () => {
      const store = await getInstallStore(deps.db);
      const reminders = store?.status === "active" ? await scanAbandonedCheckouts(deps, store.id) : 0;
      const released = await sweepExpiredReservations(deps);
      if (reminders || released) logger.info({ reminders, released }, "abandoned-cart scan");
      return { reminders, released };
    },
    // Repeatable: analytics_daily first-party columns for today and yesterday (dashboard funnel, SPEC §12).
    // Server-side purchase/refund events, one job per provider (SPEC §12).
    analytics: async (job) => {
      if (job.name === "server-event") {
        const d = job.data as { storeId: string; provider: string; event: "purchase" | "refund"; orderId: string; refundId?: string };
        return sendServerAnalyticsEvent(deps, d.storeId, d.provider, d.event, { orderId: d.orderId, ...(d.refundId ? { refundId: d.refundId } : {}) });
      }
      if (job.name !== "rollup") return { status: "skipped", reason: `unknown analytics job ${job.name}` };
      const store = await getInstallStore(deps.db);
      if (!store || store.status !== "active") return { status: "skipped", reason: "no active store" };
      const days = await rollupRecentAnalytics(deps.db, store.id);
      const pruned = await pruneAnalyticsEvents(deps.db, new Date());
      return { status: "rolled_up", days, pruned };
    },
  };
  const concurrency: Partial<Record<QueueName, number>> = { images: config.IMAGE_CONCURRENCY, imports: 1, "media-migration": 1, backups: 1 };

  const workers = (Object.entries(processors) as [QueueName, (job: Job) => Promise<unknown>][]).map(([name, fn]) => {
    const traced = async (job: Job) => {
      const started = Date.now();
      try {
        const result = await withJobSpan(`${name} ${job.name}`, (job.data as { _trace?: unknown })._trace, { "messaging.system": "bullmq", "messaging.destination.name": name, "messaging.message.id": String(job.id) }, () => fn(job));
        jobsTotal.inc({ queue: name, outcome: "completed" });
        return result;
      } catch (err) {
        jobsTotal.inc({ queue: name, outcome: "failed" });
        throw err;
      } finally {
        jobDuration.observe({ queue: name }, (Date.now() - started) / 1000);
      }
    };
    const w = new Worker(name, traced, {
      connection: connection(),
      prefix: "sk",
      concurrency: concurrency[name] ?? config.WORKER_CONCURRENCY,
      // CSV imports and migrations can run for minutes; keep the lock renewed generously.
      ...(name === "imports" || name === "media-migration" || name === "backups" ? { lockDuration: 300_000 } : {}),
    });
    w.on("failed", (job, err) => {
      jobFailures.inc({ queue: name });
      if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) jobsDeadLettered.inc({ queue: name });
      logger.warn({ queue: name, jobId: job?.id, attempts: job?.attemptsMade, err: err.message }, "job failed");
    });
    return w;
  });

  // Queue depth for every queue, read at scrape time.
  metrics.collect(async () => {
    queueDepth.reset();
    for (const name of QUEUES) {
      const counts = await queue(name).getJobCounts("waiting", "active", "delayed", "failed");
      for (const [state, n] of Object.entries(counts)) queueDepth.set({ queue: name, state }, n);
    }
  });

  return {
    deps,
    queues,
    workers,
    async loadApps() {
      const host = await AppHost.fromDirectory(config.SHOPKIT_APPS_DIR ?? join(config.SHOPKIT_DATA_DIR, "apps"), logger);
      host.setRequester(async (key, method, path, body) => {
        const res = await fetch(`${config.API_INTERNAL_URL}/api/admin/v1${path}`, {
          method,
          headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(15_000),
        });
        const text = await res.text();
        let data: unknown = text;
        try {
          data = JSON.parse(text);
        } catch {
          // not JSON
        }
        return { status: res.status, data };
      });
      deps.apps = host;
      await host.sync(deps);
    },
    async dispatchOnce() {
      // Picks up apps installed or removed by the api (throttled).
      await deps.apps?.sync(deps, { maxAgeMs: 30_000 }).catch(() => undefined);
      return (await dispatchOutbox(deps.db, publish)).dispatched;
    },
    async scheduleRecurring() {
      await queue("abandoned-cart").upsertJobScheduler("scan", { every: config.ABANDONED_SCAN_INTERVAL_MS }, { name: "scan", data: {} });
      await queue("analytics").upsertJobScheduler("rollup", { every: config.ANALYTICS_ROLLUP_INTERVAL_MS }, { name: "rollup", data: {} });
      await queue("backups").upsertJobScheduler("check", { every: config.BACKUP_CHECK_INTERVAL_MS }, { name: "check", data: {} });
    },
    async close() {
      await Promise.all(workers.map((w) => w.close()));
      await Promise.all([...queues.values()].map((q) => q.close()));
      queueConn.disconnect();
      redis.disconnect();
      await db.close();
    },
  };
}
