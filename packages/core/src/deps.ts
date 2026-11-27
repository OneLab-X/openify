import type { Keyring } from "@shopkit/crypto";
import type { Db } from "@shopkit/db";
import type { ProviderRegistry, ProviderRuntime } from "@shopkit/providers";
import type { Redis } from "ioredis";
import type { SearchEngine } from "./catalog/search.js";
import type { AppHost } from "./platform/apps.js";

export interface Logger {
  info(obj: object | string, msg?: string): void;
  warn(obj: object | string, msg?: string): void;
  error(obj: object | string, msg?: string): void;
}

/** Everything core services need. Built once per process by apps/api and apps/worker. */
export interface CoreDeps {
  db: Db;
  /**
   * Optional read replica (Phase 6 scaling): storefront catalog reads (products, collections,
   * search, facets, pages) use it; anything that writes or must see its own writes uses `db`.
   */
  readDb?: Db;
  redis: Redis;
  keyring: Keyring;
  registry: ProviderRegistry;
  runtime: ProviderRuntime;
  logger: Logger;
  /** External storefront search engine (Meilisearch); Postgres full-text is used when absent. */
  search?: SearchEngine;
  /** Test stacks only: lets outgoing webhooks and app URLs reach private addresses (SSRF guard off). */
  allowPrivateUrls?: boolean;
  /** Installed-app runtime (Phase 6): loaded app packages, their providers and handlers. */
  apps?: AppHost;
  now?: () => Date;
}

/** Who performed an action, for audit logs. */
export interface Actor {
  type: "staff" | "setup" | "system" | "api_key";
  /** Staff id (for an API key: the staff member who created it). */
  id?: string | null;
  /** Set when the request was made with an Admin API key. */
  apiKeyId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export const now = (deps: Pick<CoreDeps, "now">) => (deps.now ? deps.now() : new Date());
export const SYSTEM: Actor = { type: "system" };

/** Deps whose `db` is the read replica when one is configured (read-only code paths only). */
export const readDeps = <T extends CoreDeps>(deps: T): T => (deps.readDb ? { ...deps, db: deps.readDb } : deps);
