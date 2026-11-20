import { randomBytes } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  appManifestSchema,
  appSdk,
  signSessionToken,
  type AdminApiClient,
  type AppDefinition,
  type AppFactory,
  type AppManifest,
  type AppRuntimeContext,
} from "@shopkit/app-sdk";
import { and, appInstallations, apps, eq, inArray, providerCredentials, webhookSubscriptions } from "@shopkit/db";
import type { ProviderDefinition } from "@shopkit/providers";
import { writeAudit } from "../audit.js";
import { API_KEY_SCOPES, hasPermission, type Permission } from "../auth/permissions.js";
import { sanitizeHtml } from "../catalog/html.js";
import { now, type Actor, type CoreDeps, type Logger } from "../deps.js";
import { AppError } from "../errors.js";
import { enqueueEvent } from "../outbox.js";
import { openJson, sealJson } from "../secrets.js";
import { createApiKey, revokeApiKey } from "./api-keys.js";
import { createWebhook } from "./webhooks.js";

/**
 * App host (Phase 6 item 3). Apps are npm packages placed in the apps directory
 * (`SHOPKIT_APPS_DIR`, one package per folder). Each package.json carries a `shopkit` manifest; its
 * entry module default-exports a factory `(sdk) => AppDefinition`. Apps run in-process: manifest
 * permissions govern what the app may do through Shopkit (API scopes, provider kinds), not what its
 * code could do on the machine, so only install packages you trust (see SECURITY.md).
 */
export interface LoadedApp {
  manifest: AppManifest;
  definition: AppDefinition;
  source: string;
}

/** What a stored app row records about a module, so the admin can list it without loading code. */
export interface AppCapabilities {
  providers: { kind: string; id: string; displayName: string }[];
  adminPages: { slug: string; title: string; external: boolean }[];
  storefrontSections: { type: string; name: string }[];
  webhookTopics: string[];
  routes: { method: string; path: string; public: boolean }[];
}

export type AdminRequester = (apiKey: string, method: string, path: string, body?: unknown) => Promise<{ status: number; data: unknown }>;

const API_SCOPES = new Set<string>(API_KEY_SCOPES);

export function capabilitiesOf(def: AppDefinition): AppCapabilities {
  return {
    providers: (def.providers ?? []).map((p) => ({ kind: p.kind, id: p.id, displayName: p.displayName })),
    adminPages: (def.adminPages ?? []).map((p) => ({ slug: p.slug, title: p.title, external: !p.render && !!p.url })),
    storefrontSections: (def.storefrontSections ?? []).map((s) => ({ type: s.type, name: s.name })),
    webhookTopics: Object.keys(def.webhooks ?? {}),
    routes: (def.routes ?? []).map((r) => ({ method: r.method, path: r.path, public: !!r.public })),
  };
}

/** Rejects definitions that use capabilities the manifest did not ask the owner for. */
export function validateApp(manifest: AppManifest, def: AppDefinition): void {
  const has = (p: string) => manifest.permissions.includes(p);
  for (const p of manifest.permissions) {
    if (!p.startsWith("provides:") && !API_SCOPES.has(p)) throw new Error(`${manifest.id}: unknown permission "${p}"`);
  }
  for (const p of def.providers ?? []) {
    if (!has(`provides:${p.kind}`)) throw new Error(`${manifest.id}: provider ${p.id} needs the provides:${p.kind} permission`);
    if (p.id !== manifest.id && !p.id.startsWith(`${manifest.id}-`)) throw new Error(`${manifest.id}: provider ids must start with the app id (got ${p.id})`);
  }
  if (def.adminPages?.length && !has("provides:admin_pages")) throw new Error(`${manifest.id}: admin pages need provides:admin_pages`);
  if (def.storefrontSections?.length && !has("provides:storefront_sections")) throw new Error(`${manifest.id}: storefront sections need provides:storefront_sections`);
  if (Object.keys(def.webhooks ?? {}).length && !has("provides:webhooks")) throw new Error(`${manifest.id}: webhook handlers need provides:webhooks`);
  for (const page of def.adminPages ?? []) {
    if (!/^[a-z0-9-]{1,40}$/.test(page.slug)) throw new Error(`${manifest.id}: bad admin page slug ${page.slug}`);
    if (!page.render && !page.url) throw new Error(`${manifest.id}: admin page ${page.slug} needs render() or url`);
  }
}

/** Reads one package folder: package.json `shopkit` manifest + the default-exported factory. */
export async function loadAppPackage(dir: string): Promise<LoadedApp> {
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { name?: string; version?: string; main?: string; shopkit?: unknown };
  if (!pkg.shopkit) throw new Error(`${dir}: package.json has no "shopkit" manifest`);
  const manifest = appManifestSchema.parse({ version: pkg.version, ...(pkg.shopkit) });
  const entry = resolve(dir, manifest.entry ?? pkg.main ?? "index.js");
  if (!entry.startsWith(resolve(dir))) throw new Error(`${manifest.id}: entry must be inside the package`);
  const mod = (await import(pathToFileURL(entry).href)) as { default?: AppFactory | AppDefinition };
  const exported = mod.default;
  if (!exported) throw new Error(`${manifest.id}: entry module has no default export`);
  const definition = typeof exported === "function" ? exported(appSdk) : exported;
  validateApp(manifest, definition);
  return { manifest, definition, source: dir };
}

export class AppHost {
  readonly apps = new Map<string, LoadedApp>();
  readonly errors: { source: string; error: string }[] = [];
  /** Provider registrations this host made, by app id. */
  readonly #registered = new Map<string, ProviderDefinition[]>();
  #requester: AdminRequester | null = null;
  #lastSync = 0;

  constructor(private readonly logger: Logger) {}

  /** Loads every package folder under `dir` (missing dir = no apps). Broken packages are reported, not fatal. */
  static async fromDirectory(dir: string | undefined, logger: Logger): Promise<AppHost> {
    const host = new AppHost(logger);
    if (!dir) return host;
    const entries = await readdir(dir).catch(() => [] as string[]);
    for (const name of entries.sort()) {
      const full = join(dir, name);
      if (!(await stat(full).catch(() => null))?.isDirectory()) continue;
      try {
        host.add(await loadAppPackage(full));
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        host.errors.push({ source: full, error });
        logger.warn({ source: full, err: error }, "could not load app package");
      }
    }
    return host;
  }

  add(app: LoadedApp): void {
    if (this.apps.has(app.manifest.id)) throw new Error(`Duplicate app id ${app.manifest.id}`);
    this.apps.set(app.manifest.id, app);
  }

  get(key: string): LoadedApp | undefined {
    return this.apps.get(key);
  }

  /** How app code reaches the Admin API (in-process inject in the api, HTTP in the worker). */
  setRequester(fn: AdminRequester): void {
    this.#requester = fn;
  }

  /** Records discovered packages in `apps` so the admin can list them. */
  async publish(deps: Pick<CoreDeps, "db">): Promise<void> {
    for (const a of this.apps.values()) {
      const row = { key: a.manifest.id, name: a.manifest.name, version: a.manifest.version, manifest: a.manifest as unknown as Record<string, unknown>, capabilities: capabilitiesOf(a.definition) as unknown as Record<string, unknown>, source: a.source, available: true };
      await deps.db.insert(apps).values(row).onConflictDoUpdate({ target: apps.key, set: { ...row, discoveredAt: new Date() } });
    }
    const present = [...this.apps.keys()];
    const rows = await deps.db.select({ key: apps.key }).from(apps);
    const gone = rows.map((r) => r.key).filter((k) => !present.includes(k));
    if (gone.length) await deps.db.update(apps).set({ available: false }).where(inArray(apps.key, gone));
  }

  /**
   * Registers providers of installed apps and removes those of uninstalled ones. Called at boot,
   * after install/uninstall, and (throttled) before provider lookups in other processes.
   */
  async sync(deps: Pick<CoreDeps, "db" | "registry">, opts: { maxAgeMs?: number } = {}): Promise<void> {
    if (opts.maxAgeMs && Date.now() - this.#lastSync < opts.maxAgeMs) return;
    this.#lastSync = Date.now();
    const installed = new Set(
      (await deps.db.select({ key: appInstallations.appKey }).from(appInstallations).where(eq(appInstallations.status, "installed"))).map((r) => r.key),
    );
    for (const [key, defs] of this.#registered) {
      if (installed.has(key)) continue;
      for (const d of defs) deps.registry.unregister(d.kind, d.id);
      this.#registered.delete(key);
    }
    for (const key of installed) {
      const app = this.apps.get(key);
      if (!app || this.#registered.has(key)) continue;
      const defs = (app.definition.providers ?? []).filter((d) => !deps.registry.has(d.kind, d.id));
      for (const d of defs) deps.registry.register(d);
      this.#registered.set(key, defs);
    }
  }

  /** Runtime context handed to app code for one installation. */
  async context(deps: CoreDeps, storeId: string, key: string): Promise<AppRuntimeContext> {
    const app = this.apps.get(key);
    if (!app) throw new AppError("not_found", "App not found");
    const inst = await getInstallation(deps, storeId, key);
    const apiKey = inst.apiKey ? openJson<{ key: string }>(inst.apiKey, apiKeyAad(storeId, key), deps.keyring).key : null;
    const requester = this.#requester;
    const admin: AdminApiClient = {
      async request<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown) {
        if (!apiKey) throw new Error(`${key} was not granted any Admin API scopes`);
        if (!requester) throw new Error("Admin API is not reachable from this process");
        const res = await requester(apiKey, method, path.startsWith("/") ? path : `/${path}`, body);
        return res as { status: number; data: T };
      },
    };
    const logger = this.logger;
    return {
      app: app.manifest,
      storeId,
      publicUrl: deps.runtime.publicUrl,
      routesUrl: `${deps.runtime.publicUrl}/api/apps/${key}/r`,
      admin,
      log: { info: (o, m) => logger.info(typeof o === "string" ? { app: key, msg: o } : { app: key, ...o }, m), warn: (o, m) => logger.warn(typeof o === "string" ? { app: key, msg: o } : { app: key, ...o }, m) },
    };
  }

  /** Delivers an outgoing webhook to an in-process handler (`app://<id>` subscriptions). */
  async dispatchWebhook(deps: CoreDeps, storeId: string, key: string, topic: string, payload: Record<string, unknown>): Promise<void> {
    const handler = this.apps.get(key)?.definition.webhooks?.[topic];
    if (!handler) throw new Error(`App ${key} has no handler for ${topic}`);
    await handler(payload, await this.context(deps, storeId, key));
  }
}

const apiKeyAad = (storeId: string, key: string) => `${storeId}|app|${key}|api_key`;
const secretAad = (storeId: string, key: string) => `${storeId}|app|${key}|secret`;

function host(deps: CoreDeps): AppHost {
  if (!deps.apps) throw new AppError("not_found", "Apps are not enabled in this process");
  return deps.apps;
}

export async function getInstallation(deps: Pick<CoreDeps, "db">, storeId: string, key: string) {
  const [row] = await deps.db.select().from(appInstallations).where(and(eq(appInstallations.storeId, storeId), eq(appInstallations.appKey, key), eq(appInstallations.status, "installed")));
  if (!row) throw new AppError("not_found", "App is not installed");
  return row;
}

export interface AppListing {
  key: string;
  name: string;
  version: string;
  description: string | null;
  author: string | null;
  permissions: string[];
  capabilities: AppCapabilities;
  available: boolean;
  installed: boolean;
  installedVersion: string | null;
  installedAt: Date | null;
}

/** Apps on disk plus their install state, for Admin → Apps. */
export async function listApps(deps: Pick<CoreDeps, "db">, storeId: string): Promise<AppListing[]> {
  const rows = await deps.db.select().from(apps).orderBy(apps.name);
  const inst = await deps.db.select().from(appInstallations).where(eq(appInstallations.storeId, storeId));
  return rows.map((r) => {
    const m = r.manifest as unknown as AppManifest;
    const i = inst.find((x) => x.appKey === r.key && x.status === "installed");
    return {
      key: r.key,
      name: r.name,
      version: r.version,
      description: m.description ?? null,
      author: m.author ?? null,
      permissions: m.permissions,
      capabilities: r.capabilities as unknown as AppCapabilities,
      available: r.available,
      installed: !!i,
      installedVersion: i?.version ?? null,
      installedAt: i?.installedAt ?? null,
    };
  });
}

/**
 * Installs an app. The owner must approve every permission the manifest requests (no partial
 * grants: the app was written against all of them) and must hold each API scope themselves.
 */
export async function installApp(
  deps: CoreDeps,
  actor: Actor & { permissions: readonly string[] },
  storeId: string,
  key: string,
  approved: string[],
): Promise<{ appSecret: string }> {
  const app = host(deps).get(key);
  if (!app) throw new AppError("not_found", "App package not found");
  const requested = new Set(app.manifest.permissions);
  const granted = new Set(approved);
  if (requested.size !== granted.size || [...requested].some((p) => !granted.has(p))) {
    throw new AppError("validation_failed", "Approve exactly the permissions the app requests", { requested: [...requested] });
  }
  const scopes = [...requested].filter((p) => API_SCOPES.has(p)) as Permission[];
  const missing = scopes.filter((s) => !hasPermission(actor.permissions, s));
  if (missing.length) throw new AppError("forbidden", `You can't grant permissions you don't hold: ${missing.join(", ")}`);
  const [existing] = await deps.db.select().from(appInstallations).where(and(eq(appInstallations.storeId, storeId), eq(appInstallations.appKey, key)));
  if (existing?.status === "installed") throw new AppError("conflict", "App is already installed");

  const appSecret = `appsec_${randomBytes(32).toString("base64url")}`;
  const apiKey = scopes.length ? await createApiKey(deps, actor, storeId, { name: `App: ${app.manifest.name}`, scopes, rateLimitPerMinute: 600 }) : null;
  const values = {
    storeId,
    appKey: key,
    version: app.manifest.version,
    status: "installed" as const,
    grantedPermissions: [...requested],
    apiKeyId: apiKey?.apiKey.id ?? null,
    apiKey: apiKey ? sealJson({ key: apiKey.key }, apiKeyAad(storeId, key), deps.keyring) : null,
    secret: sealJson({ secret: appSecret }, secretAad(storeId, key), deps.keyring),
    installedBy: actor.id ?? null,
    installedAt: now(deps),
    uninstalledAt: null,
  };
  const installationId = await deps.db.transaction(async (tx) => {
    const [row] = existing
      ? await tx.update(appInstallations).set(values).where(eq(appInstallations.id, existing.id)).returning({ id: appInstallations.id })
      : await tx.insert(appInstallations).values(values).returning({ id: appInstallations.id });
    const topics = Object.keys(app.definition.webhooks ?? {});
    if (topics.length) {
      await createWebhook(deps, actor, storeId, { url: `app://${key}`, topics: topics as never, description: `${app.manifest.name} (app)` }, { appInstallationId: row!.id, db: tx });
    }
    await enqueueEvent(tx, { storeId, type: "app.installed", payload: { appKey: key, installationId: row!.id } });
    await writeAudit(tx, actor, { storeId, action: "app.installed", resourceType: "app", resourceId: key, metadata: { version: app.manifest.version, permissions: [...requested] } });
    return row!.id;
  });
  await host(deps).sync(deps);
  deps.logger.info({ app: key, installationId }, "app installed");
  return { appSecret };
}

/** Uninstalls: revokes the app's key, removes its webhooks, switches its providers off. */
export async function uninstallApp(deps: CoreDeps, actor: Actor, storeId: string, key: string): Promise<void> {
  const inst = await getInstallation(deps, storeId, key);
  const app = deps.apps?.get(key);
  if (inst.apiKeyId) await revokeApiKey(deps, actor, storeId, inst.apiKeyId).catch(() => undefined);
  await deps.db.transaction(async (tx) => {
    await tx.update(appInstallations).set({ status: "uninstalled", uninstalledAt: now(deps), apiKey: null }).where(eq(appInstallations.id, inst.id));
    await tx.delete(webhookSubscriptions).where(eq(webhookSubscriptions.appInstallationId, inst.id));
    const providerIds = (app?.definition.providers ?? []).map((p) => p.id);
    if (providerIds.length) {
      await tx.update(providerCredentials).set({ enabled: false }).where(and(eq(providerCredentials.storeId, storeId), inArray(providerCredentials.provider, providerIds)));
    }
    await enqueueEvent(tx, { storeId, type: "app.uninstalled", payload: { appKey: key, installationId: inst.id } });
    await writeAudit(tx, actor, { storeId, action: "app.uninstalled", resourceType: "app", resourceId: key });
  });
  await deps.apps?.sync(deps);
}

/** Session token for an admin page iframe (5 minutes), plus where the iframe should point. */
export async function openAppPage(deps: CoreDeps, storeId: string, key: string, slug: string, staffId: string): Promise<{ src: string; token: string; title: string }> {
  const app = host(deps).get(key);
  const page = app?.definition.adminPages?.find((p) => p.slug === slug);
  if (!app || !page) throw new AppError("not_found", "App page not found");
  const inst = await getInstallation(deps, storeId, key);
  const { secret } = openJson<{ secret: string }>(inst.secret, secretAad(storeId, key), deps.keyring);
  const token = signSessionToken(secret, { iss: deps.runtime.publicUrl, aud: key, sub: staffId, store: storeId, perms: inst.grantedPermissions });
  const src = page.render
    ? `${deps.runtime.publicUrl}/api/apps/${key}/admin/${slug}?session=${encodeURIComponent(token)}`
    : `${page.url!}${page.url!.includes("?") ? "&" : "?"}shopkit_session=${encodeURIComponent(token)}`;
  return { src, token, title: page.title };
}

/** The installation's app secret (verifies session tokens for in-process pages and routes). */
export async function appSecret(deps: CoreDeps, storeId: string, key: string): Promise<string> {
  const inst = await getInstallation(deps, storeId, key);
  return openJson<{ secret: string }>(inst.secret, secretAad(storeId, key), deps.keyring).secret;
}

/** Sections installed apps offer to the theme (`app-section` blocks). */
export async function listAppSections(deps: CoreDeps, storeId: string): Promise<{ app: string; type: string; name: string }[]> {
  if (!deps.apps) return [];
  const installed = await deps.db.select({ key: appInstallations.appKey }).from(appInstallations).where(and(eq(appInstallations.storeId, storeId), eq(appInstallations.status, "installed")));
  return installed.flatMap(({ key }) => (deps.apps!.get(key)?.definition.storefrontSections ?? []).map((s) => ({ app: key, type: s.type, name: s.name })));
}

/** Renders an app's storefront section server-side; the HTML is sanitised like rich text. */
export async function renderAppSection(deps: CoreDeps, storeId: string, key: string, type: string, settings: Record<string, unknown>): Promise<string> {
  await getInstallation(deps, storeId, key);
  const section = host(deps).get(key)?.definition.storefrontSections?.find((s) => s.type === type);
  if (!section) throw new AppError("not_found", "Section not found");
  return sanitizeHtml(await section.render(settings, await host(deps).context(deps, storeId, key)));
}
