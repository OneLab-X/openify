import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { bytea, createdAt, pk, updatedAt } from "./columns.js";
import { stores } from "./stores.js";
import type { StoredSecret } from "./staff.js";

export const providerKind = pgEnum("provider_kind", ["payment", "storage", "email", "analytics", "shipping"]);
export const providerMode = pgEnum("provider_mode", ["test", "live"]);

/** SPEC §6. Secrets are envelope-encrypted; `config` holds non-secret settings shown in the UI. */
export const providerCredentials = pgTable(
  "provider_credentials",
  {
    id: pk(),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    kind: providerKind().notNull(),
    provider: text().notNull(),
    mode: providerMode().notNull(),
    config: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    ciphertext: bytea().notNull(),
    iv: bytea().notNull(),
    authTag: bytea().notNull(),
    wrappedDek: bytea().notNull(),
    dekIv: bytea().notNull(),
    dekTag: bytea().notNull(),
    keyVersion: integer().notNull(),
    last4: text(),
    enabled: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    rotatedAt: timestamp({ withTimezone: true }),
  },
  (t) => [uniqueIndex("provider_credentials_uq").on(t.storeId, t.kind, t.provider, t.mode)],
);

/** Transactional outbox (SPEC §13): written in the same transaction as the data change. */
export const outboxEvents = pgTable(
  "outbox_events",
  {
    id: pk(),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    type: text().notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    availableAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    dispatchedAt: timestamp({ withTimezone: true }),
    attempts: integer().notNull().default(0),
    lastError: text(),
    createdAt: createdAt(),
  },
  (t) => [
    index("outbox_events_pending_idx").on(t.availableAt).where(sql`${t.dispatchedAt} is null`),
    index("outbox_events_store_idx").on(t.storeId, t.createdAt),
  ],
);

export const media = pgTable(
  "media",
  {
    id: pk(),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    storageProvider: text().notNull(),
    storageKey: text().notNull(),
    filename: text().notNull(),
    contentType: text().notNull(),
    byteSize: bigint({ mode: "number" }).notNull(),
    width: integer(),
    height: integer(),
    alt: text(),
    checksumSha256: text().notNull(),
    visibility: text().$type<"public" | "private">().notNull().default("public"),
    /** pending: direct upload not confirmed yet; ready: original stored; processed by the images queue. */
    status: text().$type<"pending" | "ready" | "failed">().notNull().default("ready"),
    /** Resized WebP/AVIF renditions written by the worker (sharp). */
    renditions: jsonb().$type<MediaRendition[]>().notNull().default([]),
    processedAt: timestamp({ withTimezone: true }),
    processingError: text(),
    /** Original URL for imported images (idempotent CSV re-import). */
    sourceUrl: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("media_store_key_uq").on(t.storeId, t.storageKey), index("media_store_source_idx").on(t.storeId, t.sourceUrl)],
);

export interface MediaRendition {
  width: number;
  height: number;
  format: "webp" | "avif";
  key: string;
  bytes: number;
}

export const jobStatus = pgEnum("job_status", ["queued", "running", "completed", "failed"]);

/**
 * Long-running merchant jobs (CSV import/export, media migration) with progress and an error report
 * (SPEC §8 `jobs_log`). BullMQ holds the queue state; this row is what the admin shows.
 */
export const jobsLog = pgTable(
  "jobs_log",
  {
    id: pk(),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    type: text().$type<"product_import" | "product_export" | "media_migration" | "shopify_import" | "woocommerce_import">().notNull(),
    status: jobStatus().notNull().default("queued"),
    input: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    processed: integer().notNull().default(0),
    total: integer(),
    result: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    errors: jsonb().$type<JobError[]>().notNull().default([]),
    errorCount: integer().notNull().default(0),
    createdBy: uuid(),
    startedAt: timestamp({ withTimezone: true }),
    finishedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("jobs_log_store_idx").on(t.storeId, t.createdAt.desc())],
);

export interface JobError {
  line?: number;
  ref?: string;
  message: string;
}

/** Outgoing webhooks (SPEC §10, §13): one subscription per URL, signed with its own HMAC secret. */
export const webhookSubscriptions = pgTable(
  "webhook_subscriptions",
  {
    id: pk(),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    url: text().notNull(),
    topics: text().array().notNull(),
    /** Envelope-encrypted signing secret (StoredSecret JSON). */
    secret: jsonb().$type<StoredSecret>().notNull(),
    description: text(),
    enabled: boolean().notNull().default(true),
    disabledAt: timestamp({ withTimezone: true }),
    disabledReason: text(),
    /** Deliveries that exhausted their retries in a row; reset on any success. */
    consecutiveFailures: integer().notNull().default(0),
    /** Set when an installed app owns this subscription (removed on uninstall). */
    appInstallationId: uuid(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("webhook_subscriptions_store_idx").on(t.storeId)],
);

export const webhookDeliveryStatus = pgEnum("webhook_delivery_status", ["pending", "success", "failed"]);

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: pk(),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    subscriptionId: uuid()
      .notNull()
      .references(() => webhookSubscriptions.id, { onDelete: "cascade" }),
    /** Outbox event that produced it: receivers dedupe on this (X-Shopkit-Event-Id). */
    eventId: uuid().notNull(),
    topic: text().notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    status: webhookDeliveryStatus().notNull().default("pending"),
    attempts: integer().notNull().default(0),
    responseStatus: integer(),
    responseBody: text(),
    error: text(),
    durationMs: integer(),
    lastAttemptAt: timestamp({ withTimezone: true }),
    deliveredAt: timestamp({ withTimezone: true }),
    /** Manual replays are new rows pointing at the original. */
    replayOf: uuid(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("webhook_deliveries_event_uq").on(t.subscriptionId, t.eventId).where(sql`${t.replayOf} is null`),
    index("webhook_deliveries_store_idx").on(t.storeId, t.createdAt.desc()),
    index("webhook_deliveries_sub_idx").on(t.subscriptionId, t.createdAt.desc()),
  ],
);

export const appInstallStatus = pgEnum("app_install_status", ["installed", "uninstalled"]);

/**
 * App packages seen on disk (SPEC §8 `apps`): one row per app id, refreshed at boot from the apps
 * directory so the admin can list what is available to install.
 */
export const apps = pgTable("apps", {
  id: pk(),
  key: text().notNull().unique(),
  name: text().notNull(),
  version: text().notNull(),
  manifest: jsonb().$type<Record<string, unknown>>().notNull(),
  /** Admin pages / sections / providers the module declares (for listing without loading code). */
  capabilities: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  source: text().notNull(),
  available: boolean().notNull().default(true),
  discoveredAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: updatedAt(),
});

/** An app installed in a store with the permissions the owner approved. */
export const appInstallations = pgTable(
  "app_installations",
  {
    id: pk(),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    appKey: text().notNull(),
    version: text().notNull(),
    status: appInstallStatus().notNull().default("installed"),
    grantedPermissions: text().array().notNull(),
    /** Admin API key the app's server code calls the API with (scopes = granted API permissions). */
    apiKeyId: uuid(),
    apiKey: jsonb().$type<StoredSecret>(),
    /** App secret: signs admin-page session tokens and webhook payloads for this installation. */
    secret: jsonb().$type<StoredSecret>().notNull(),
    installedBy: uuid(),
    installedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    uninstalledAt: timestamp({ withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("app_installations_store_app_uq").on(t.storeId, t.appKey)],
);

/**
 * External id → Shopkit id for importers (Shopify, WooCommerce, PLS migration). Re-running an
 * import finds what it created last time and updates or skips it instead of duplicating.
 */
export const importRefs = pgTable(
  "import_refs",
  {
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    source: text().notNull(),
    kind: text().notNull(),
    externalId: text().notNull(),
    internalId: uuid().notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("import_refs_uq").on(t.storeId, t.source, t.kind, t.externalId)],
);

export const backupStatus = pgEnum("backup_status", ["running", "completed", "failed"]);

/**
 * Backups (SPEC §14): a pg_dump (custom format, compressed) plus a media manifest, written to the
 * active storage provider under `backups/<id>/`. Local-disk media is copied into the backup too.
 */
export const backups = pgTable(
  "backups",
  {
    id: pk(),
    storeId: uuid()
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    trigger: text().$type<"scheduled" | "manual">().notNull(),
    status: backupStatus().notNull().default("running"),
    storageProvider: text().notNull(),
    prefix: text().notNull(),
    dbBytes: bigint({ mode: "number" }),
    mediaCount: integer(),
    mediaCopied: integer(),
    fingerprint: text(),
    error: text(),
    startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("backups_store_idx").on(t.storeId, t.createdAt.desc())],
);
