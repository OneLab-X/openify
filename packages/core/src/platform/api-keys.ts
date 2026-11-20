import { randomBytes } from "node:crypto";
import { sha256Hex } from "@shopkit/crypto";
import { and, apiKeys, desc, eq, isNull } from "@shopkit/db";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { getStaff, permissionsFor } from "../auth/staff.js";
import { API_KEY_SCOPES, hasPermission, type Permission } from "../auth/permissions.js";
import { now, type Actor, type CoreDeps } from "../deps.js";
import { AppError } from "../errors.js";

/**
 * Admin API keys (SPEC §9). The full key is shown once; only its SHA-256 is stored (keys carry 192
 * bits of randomness, so a fast hash is enough). Format: `shpk_<prefix>_<secret>`; the prefix is
 * stored in clear so a key can be recognised in the UI and rate-limited before any DB lookup.
 */
export const API_KEY_PATTERN = /^shpk_([a-z0-9]{8})_([A-Za-z0-9_-]{32})$/;

export const apiKeyInput = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: z.array(z.enum(API_KEY_SCOPES as [Permission, ...Permission[]])).min(1),
  expiresAt: z.coerce.date().nullable().optional(),
  rateLimitPerMinute: z.number().int().min(1).max(10_000).default(120),
});
export type ApiKeyInput = z.input<typeof apiKeyInput>;

export interface ApiKeyView {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  rateLimitPerMinute: number;
  createdBy: string | null;
  lastUsedAt: Date | null;
  lastUsedIp: string | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

const view = (r: typeof apiKeys.$inferSelect): ApiKeyView => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  scopes: r.scopes,
  rateLimitPerMinute: r.rateLimitPerMinute,
  createdBy: r.createdBy,
  lastUsedAt: r.lastUsedAt,
  lastUsedIp: r.lastUsedIp,
  expiresAt: r.expiresAt,
  revokedAt: r.revokedAt,
  createdAt: r.createdAt,
});

export async function listApiKeys(deps: Pick<CoreDeps, "db">, storeId: string): Promise<ApiKeyView[]> {
  const rows = await deps.db.select().from(apiKeys).where(eq(apiKeys.storeId, storeId)).orderBy(desc(apiKeys.createdAt));
  return rows.map(view);
}

/** Creates a key. Its scopes must be a subset of what the creating staff member holds. */
export async function createApiKey(
  deps: CoreDeps,
  actor: Actor & { permissions: readonly string[] },
  storeId: string,
  input: ApiKeyInput,
): Promise<{ key: string; apiKey: ApiKeyView }> {
  const d = apiKeyInput.parse(input);
  if (!actor.id || actor.type !== "staff") throw new AppError("forbidden", "Only staff can create API keys");
  const missing = d.scopes.filter((s) => !hasPermission(actor.permissions, s));
  if (missing.length) throw new AppError("forbidden", `You can't grant scopes you don't hold: ${missing.join(", ")}`);
  if (d.expiresAt && d.expiresAt.getTime() <= now(deps).getTime()) throw new AppError("validation_failed", "Expiry must be in the future");
  const prefix = randomBytes(6).toString("base64url").toLowerCase().replace(/[^a-z0-9]/g, "0").slice(0, 8).padEnd(8, "0");
  const secret = randomBytes(24).toString("base64url");
  const key = `shpk_${prefix}_${secret}`;
  const [row] = await deps.db
    .insert(apiKeys)
    .values({
      storeId,
      name: d.name,
      prefix,
      keyHash: sha256Hex(key),
      scopes: [...new Set(d.scopes)],
      rateLimitPerMinute: d.rateLimitPerMinute,
      createdBy: actor.id,
      expiresAt: d.expiresAt ?? null,
    })
    .returning();
  await writeAudit(deps.db, actor, { storeId, action: "api_key.created", resourceType: "api_key", resourceId: row!.id, metadata: { name: d.name, scopes: d.scopes } });
  return { key, apiKey: view(row!) };
}

export async function revokeApiKey(deps: CoreDeps, actor: Actor, storeId: string, id: string): Promise<void> {
  const [row] = await deps.db
    .update(apiKeys)
    .set({ revokedAt: now(deps) })
    .where(and(eq(apiKeys.storeId, storeId), eq(apiKeys.id, id), isNull(apiKeys.revokedAt)))
    .returning({ id: apiKeys.id });
  if (!row) throw new AppError("not_found", "API key not found");
  await writeAudit(deps.db, actor, { storeId, action: "api_key.revoked", resourceType: "api_key", resourceId: id });
}

export interface ApiKeyPrincipal {
  keyId: string;
  storeId: string;
  staffId: string;
  /** Effective permissions: the key's scopes that its creator still holds. */
  permissions: Permission[];
  rateLimitPerMinute: number;
}

const LAST_USED_THROTTLE_MS = 60_000;

/**
 * Resolves a bearer key to a principal, or null when it is unknown, revoked, expired, or its
 * creator has been removed or disabled. Scopes shrink with the creator's role, so demoting a staff
 * member also narrows their keys.
 */
export async function authenticateApiKey(deps: CoreDeps, key: string, ip?: string | null): Promise<ApiKeyPrincipal | null> {
  if (!API_KEY_PATTERN.test(key)) return null;
  const [row] = await deps.db.select().from(apiKeys).where(eq(apiKeys.keyHash, sha256Hex(key)));
  const at = now(deps);
  if (!row || row.revokedAt || (row.expiresAt && row.expiresAt <= at) || !row.createdBy) return null;
  const staff = await getStaff(deps.db, row.storeId, row.createdBy);
  if (!staff || staff.disabledAt) return null;
  const granted = await permissionsFor(deps.db, staff.roleId);
  const permissions = row.scopes.filter((s): s is Permission => hasPermission(granted, s as Permission));
  if (!row.lastUsedAt || at.getTime() - row.lastUsedAt.getTime() > LAST_USED_THROTTLE_MS) {
    await deps.db.update(apiKeys).set({ lastUsedAt: at, lastUsedIp: ip ?? null }).where(eq(apiKeys.id, row.id));
  }
  return { keyId: row.id, storeId: row.storeId, staffId: staff.id, permissions, rateLimitPerMinute: row.rateLimitPerMinute };
}

/** Per-key limit for the rate limiter, by prefix (cheap, cached by the caller). */
export async function apiKeyRateLimit(deps: Pick<CoreDeps, "db">, prefix: string): Promise<number | null> {
  const [row] = await deps.db.select({ limit: apiKeys.rateLimitPerMinute }).from(apiKeys).where(eq(apiKeys.prefix, prefix)).limit(1);
  return row?.limit ?? null;
}

/** Revokes every key created by a staff member (called when they are disabled or removed). */
export async function revokeKeysOf(deps: CoreDeps, storeId: string, staffId: string): Promise<number> {
  const rows = await deps.db
    .update(apiKeys)
    .set({ revokedAt: now(deps) })
    .where(and(eq(apiKeys.storeId, storeId), eq(apiKeys.createdBy, staffId), isNull(apiKeys.revokedAt)))
    .returning({ id: apiKeys.id });
  return rows.length;
}
