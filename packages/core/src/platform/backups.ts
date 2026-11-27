import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import { and, backups, desc, eq, inArray, media, sql, type Db } from "@shopkit/db";
import type { StorageProvider } from "@shopkit/providers";
import { writeAudit } from "../audit.js";
import { loadProvider } from "../credentials.js";
import { now, type Actor, type CoreDeps } from "../deps.js";
import { AppError } from "../errors.js";
import { activeStorage } from "../media.js";
import { enqueueEvent } from "../outbox.js";
import { getSetting } from "../settings.js";
import { getInstallStore } from "../stores.js";

/**
 * Backups (SPEC §14, Phase 6 item 6). Each backup is a folder `backups/<id>/` in the active storage
 * provider: `db.dump` (pg_dump custom format, compressed), `manifest.json` (media list, data
 * fingerprint) and, when media lives on local disk, `media/<key>` copies of every object.
 * Restore (`pnpm shopkit backup:restore <folder>`) runs pg_restore, puts local media back and
 * re-checks the fingerprint. Back up `.env` separately: the master key is not in the dump.
 */
export const BACKUP_FILES = ["db.dump", "manifest.json"] as const;
const MANIFEST_VERSION = 1;
/** Tables whose rows change while a backup is being taken or restored (the backup log itself). */
const FINGERPRINT_EXCLUDE = new Set(["backups"]);

export interface BackupManifest {
  version: number;
  backupId: string;
  storeId: string;
  createdAt: string;
  schemaVersion: string | null;
  fingerprint: string;
  tables: Record<string, string>;
  media: { id: string; provider: string; key: string; bytes: number; sha256: string; renditions: string[] }[];
  mediaCopied: boolean;
}

/**
 * Order-independent hash of every table's rows (except the backup log). Two databases with the
 * same fingerprint hold the same data, which is what the restore drill checks.
 */
export async function fingerprint(db: Db): Promise<{ fingerprint: string; tables: Record<string, string> }> {
  const { rows } = await db.execute<{ table_name: string }>(sql`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`);
  const tables: Record<string, string> = {};
  for (const { table_name } of rows) {
    if (FINGERPRINT_EXCLUDE.has(table_name)) continue;
    const ident = sql.identifier(table_name);
    const { rows: h } = await db.execute<{ h: string | null; n: number }>(sql`select md5(coalesce(string_agg(r, '' order by r), '')) as h, count(*)::int as n from (select md5(t::text) as r from ${ident} t) x`);
    tables[table_name] = `${h[0]!.n}:${h[0]!.h}`;
  }
  const { createHash } = await import("node:crypto");
  const digest = createHash("sha256").update(JSON.stringify(tables)).digest("hex");
  return { fingerprint: digest, tables };
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", (e) => reject(new Error(`${cmd} could not start: ${e.message} (install the PostgreSQL 17 client tools)`)));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with ${code}: ${err.trim().slice(-2000)}`))));
  });
}

/** Splits a postgres URL into libpq env vars so the password never shows in `ps`. */
function pgEnv(databaseUrl: string): NodeJS.ProcessEnv {
  const u = new URL(databaseUrl);
  return {
    ...process.env,
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: u.pathname.replace(/^\//, ""),
    ...(u.searchParams.get("sslmode") ? { PGSSLMODE: u.searchParams.get("sslmode")! } : {}),
  };
}

export async function getBackupConfig(deps: Pick<CoreDeps, "db">, storeId: string) {
  return getSetting(deps.db, storeId, "backups.config");
}

export async function listBackups(deps: Pick<CoreDeps, "db">, storeId: string) {
  return deps.db.select().from(backups).where(eq(backups.storeId, storeId)).orderBy(desc(backups.createdAt)).limit(100);
}

/** Records a backup and queues it for the worker (outbox → `backups` queue). */
export async function requestBackup(deps: CoreDeps, actor: Actor, storeId: string, trigger: "manual" | "scheduled" = "manual", opts: { queue?: boolean } = {}) {
  const running = await deps.db.select({ id: backups.id }).from(backups).where(and(eq(backups.storeId, storeId), eq(backups.status, "running")));
  if (running.length) throw new AppError("conflict", "A backup is already running");
  const { id: provider } = await activeStorage(deps, storeId);
  return deps.db.transaction(async (tx) => {
    const [row] = await tx.insert(backups).values({ storeId, trigger, storageProvider: provider, prefix: "pending" }).returning();
    const prefix = `backups/${row!.id}`;
    await tx.update(backups).set({ prefix }).where(eq(backups.id, row!.id));
    // The CLI (`backup:create`) runs the backup itself, so it skips the queue.
    if (opts.queue !== false) await enqueueEvent(tx, { storeId, type: "backup.requested", payload: { backupId: row!.id } });
    await writeAudit(tx, actor, { storeId, action: "backup.requested", resourceType: "backup", resourceId: row!.id, metadata: { trigger } });
    return { ...row!, prefix };
  });
}

async function storageById(deps: CoreDeps, storeId: string, provider: string): Promise<StorageProvider> {
  const p = await loadProvider(deps, { storeId, kind: "storage", provider, mode: "live" });
  if (!p) throw new Error(`Storage provider ${provider} is not configured`);
  return p;
}

/**
 * Takes the backup (worker job or `backup:create`). Idempotent per backup row: a completed backup
 * is skipped, a crashed one is re-run from scratch into the same folder.
 */
export async function runBackup(deps: CoreDeps, backupId: string, opts: { databaseUrl: string; pgDump?: string }): Promise<{ status: string; backupId: string }> {
  const [row] = await deps.db.select().from(backups).where(eq(backups.id, backupId));
  if (!row) return { status: "skipped", backupId };
  if (row.status === "completed") return { status: "skipped", backupId };
  const work = await mkdtemp(join(tmpdir(), "shopkit-backup-"));
  try {
    const storage = await storageById(deps, row.storeId, row.storageProvider);
    const dumpPath = join(work, "db.dump");
    // Fingerprint first; pg_dump runs in its own snapshot right after (quiesce writers for a drill).
    const fp = await fingerprint(deps.db);
    await run(opts.pgDump ?? "pg_dump", ["--format=custom", "--compress=6", "--no-owner", "--no-privileges", "--file", dumpPath], pgEnv(opts.databaseUrl));
    const dbBytes = (await stat(dumpPath)).size;
    await storage.put(`${row.prefix}/db.dump`, createReadStream(dumpPath), { contentType: "application/octet-stream" });

    const rows = await deps.db.select().from(media).where(eq(media.storeId, row.storeId));
    let copied = 0;
    const localProviders = new Set(rows.map((m) => m.storageProvider).filter((p) => p === "local" || p.startsWith("local")));
    for (const m of rows) {
      if (!localProviders.has(m.storageProvider)) continue;
      const source = await storageById(deps, row.storeId, m.storageProvider);
      for (const key of [m.storageKey, ...m.renditions.map((r) => r.key)]) {
        const obj = await source.get(key);
        if (!obj) continue;
        await storage.put(`${row.prefix}/media/${m.storageProvider}/${key}`, obj.body, { contentType: obj.contentType ?? "application/octet-stream" });
        copied++;
      }
    }
    const { rows: mig } = await deps.db.execute<{ hash: string }>(sql`select hash from drizzle.__drizzle_migrations order by created_at desc limit 1`).catch(() => ({ rows: [] as { hash: string }[] }));
    const manifest: BackupManifest = {
      version: MANIFEST_VERSION,
      backupId: row.id,
      storeId: row.storeId,
      createdAt: now(deps).toISOString(),
      schemaVersion: mig[0]?.hash ?? null,
      fingerprint: fp.fingerprint,
      tables: fp.tables,
      media: rows.map((m) => ({ id: m.id, provider: m.storageProvider, key: m.storageKey, bytes: m.byteSize, sha256: m.checksumSha256, renditions: m.renditions.map((r) => r.key) })),
      mediaCopied: copied > 0,
    };
    await storage.put(`${row.prefix}/manifest.json`, Buffer.from(JSON.stringify(manifest, null, 2)), { contentType: "application/json" });
    await deps.db
      .update(backups)
      .set({ status: "completed", dbBytes, mediaCount: rows.length, mediaCopied: copied, fingerprint: fp.fingerprint, error: null, finishedAt: now(deps) })
      .where(eq(backups.id, row.id));
    await pruneBackups(deps, row.storeId);
    return { status: "completed", backupId: row.id };
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
    await deps.db.transaction(async (tx) => {
      await tx.update(backups).set({ status: "failed", error: message, finishedAt: now(deps) }).where(eq(backups.id, row.id));
      await enqueueEvent(tx, { storeId: row.storeId, type: "backup.failed", payload: { backupId: row.id, error: message.slice(0, 300) } });
    });
    throw err;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Keeps the newest `retain` completed backups; deletes older ones (files and rows). */
export async function pruneBackups(deps: CoreDeps, storeId: string): Promise<number> {
  const { retain } = await getBackupConfig(deps, storeId);
  const done = await deps.db.select().from(backups).where(and(eq(backups.storeId, storeId), inArray(backups.status, ["completed", "failed"]))).orderBy(desc(backups.createdAt));
  const completed = done.filter((b) => b.status === "completed");
  const keep = new Set(completed.slice(0, retain).map((b) => b.id));
  // Failed attempts older than the oldest kept backup go too.
  const oldestKept = completed[Math.min(retain, completed.length) - 1]?.createdAt;
  const drop = done.filter((b) => !keep.has(b.id) && (b.status === "completed" || (oldestKept && b.createdAt < oldestKept)));
  for (const b of drop) {
    try {
      const storage = await storageById(deps, storeId, b.storageProvider);
      for await (const key of storage.list(`${b.prefix}/`)) await storage.delete(key);
    } catch (err) {
      deps.logger.warn({ backupId: b.id, err: err instanceof Error ? err.message : String(err) }, "could not delete old backup files");
    }
    await deps.db.delete(backups).where(eq(backups.id, b.id));
  }
  return drop.length;
}

/** Repeatable worker check: starts a scheduled backup when the last one is older than the interval. */
export async function scheduleDueBackup(deps: CoreDeps): Promise<string | null> {
  const store = await getInstallStore(deps.db);
  if (!store || store.status !== "active") return null;
  const cfg = await getBackupConfig(deps, store.id);
  if (!cfg.enabled) return null;
  const [last] = await deps.db
    .select({ at: backups.createdAt, status: backups.status })
    .from(backups)
    .where(and(eq(backups.storeId, store.id), inArray(backups.status, ["completed", "running"])))
    .orderBy(desc(backups.createdAt))
    .limit(1);
  if (last && now(deps).getTime() - last.at.getTime() < cfg.intervalHours * 3_600_000) return null;
  if (last?.status === "running") return null;
  return (await requestBackup(deps, { type: "system" }, store.id, "scheduled")).id;
}

/** Copies every file of a backup into a local folder (for off-site copies and restores). */
export async function downloadBackup(deps: CoreDeps, storeId: string, backupId: string, dir: string): Promise<number> {
  const [row] = await deps.db.select().from(backups).where(and(eq(backups.storeId, storeId), eq(backups.id, backupId)));
  if (!row || row.status !== "completed") throw new AppError("not_found", "Completed backup not found");
  const storage = await storageById(deps, storeId, row.storageProvider);
  let n = 0;
  for await (const key of storage.list(`${row.prefix}/`)) {
    const obj = await storage.get(key);
    if (!obj) continue;
    const out = join(dir, key.slice(row.prefix.length + 1));
    if (relative(dir, out).startsWith("..")) continue;
    await mkdir(dirname(out), { recursive: true });
    await pipeline(obj.body, createWriteStream(out));
    n++;
  }
  return n;
}

export async function readBackupFile(deps: CoreDeps, storeId: string, backupId: string, file: (typeof BACKUP_FILES)[number]) {
  const [row] = await deps.db.select().from(backups).where(and(eq(backups.storeId, storeId), eq(backups.id, backupId)));
  if (!row || row.status !== "completed") throw new AppError("not_found", "Completed backup not found");
  const obj = await (await storageById(deps, storeId, row.storageProvider)).get(`${row.prefix}/${file}`);
  if (!obj) throw new AppError("not_found", "Backup file missing from storage");
  return obj;
}

async function* walk(dir: string): AsyncGenerator<string> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

/**
 * Restores a downloaded backup folder into this install: pg_restore (replacing everything), local
 * media put back through the storage provider, then the fingerprint is compared to the manifest.
 */
export async function restoreBackup(
  deps: CoreDeps,
  dir: string,
  opts: { databaseUrl: string; pgRestore?: string; log?: (line: string) => void },
): Promise<{ identical: boolean; fingerprint: string; expected: string; mediaRestored: number; missingMedia: number; differences: string[] }> {
  const log = opts.log ?? (() => undefined);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as BackupManifest;
  if (manifest.version !== MANIFEST_VERSION) throw new Error(`Unsupported backup manifest version ${manifest.version}`);
  log(`restoring backup ${manifest.backupId} taken ${manifest.createdAt}`);
  await run(opts.pgRestore ?? "pg_restore", ["--clean", "--if-exists", "--no-owner", "--no-privileges", "--single-transaction", "--dbname", new URL(opts.databaseUrl).pathname.slice(1), join(dir, "db.dump")], pgEnv(opts.databaseUrl));
  log("database restored");
  // The dump was taken while its own backup row said "running": mark it done, and any other
  // in-flight attempt captured in the dump as interrupted.
  await deps.db.update(backups).set({ status: "completed", fingerprint: manifest.fingerprint, finishedAt: new Date(manifest.createdAt) }).where(eq(backups.id, manifest.backupId));
  await deps.db.update(backups).set({ status: "failed", error: "Interrupted (restored from an earlier backup)" }).where(eq(backups.status, "running"));

  let mediaRestored = 0;
  const mediaDir = join(dir, "media");
  if (await stat(mediaDir).catch(() => null)) {
    for await (const file of walk(mediaDir)) {
      const [provider, ...rest] = relative(mediaDir, file).split("/");
      const storage = await storageById(deps, manifest.storeId, provider!);
      await storage.put(rest.join("/"), createReadStream(file), { contentType: "application/octet-stream" });
      mediaRestored++;
    }
    log(`${mediaRestored} media file(s) restored`);
  }
  let missingMedia = 0;
  const providers = new Map<string, StorageProvider>();
  for (const m of manifest.media) {
    let s = providers.get(m.provider);
    if (!s) {
      s = await storageById(deps, manifest.storeId, m.provider);
      providers.set(m.provider, s);
    }
    const obj = await s.get(m.key);
    if (!obj) missingMedia++;
    else obj.body.destroy();
  }
  const fp = await fingerprint(deps.db);
  const differences = Object.keys({ ...fp.tables, ...manifest.tables }).filter((t) => fp.tables[t] !== manifest.tables[t]);
  return { identical: fp.fingerprint === manifest.fingerprint, fingerprint: fp.fingerprint, expected: manifest.fingerprint, mediaRestored, missingMedia, differences };
}

