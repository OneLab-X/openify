import { authenticateApiKey, hasPermission, permissionsFor, touchSession, getStaff, twoFactorSetupRequired, AppError, type Actor, type Permission, type StaffSession } from "@shopkit/core";
import { safeEqual } from "@shopkit/crypto";
import type { FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from "fastify";
import type { AppDeps } from "../deps.js";
import { SESSION_COOKIE } from "./cookies.js";

declare module "fastify" {
  interface FastifyRequest {
    staff?: { id: string; storeId: string; permissions: string[]; session: StaffSession | null; token: string | null; apiKeyId?: string };
  }
}

/** Set by `rewriteUrl` on requests that arrived on the versioned public path `/api/admin/v1/*`. */
export const API_VERSION = Symbol.for("shopkit.apiVersion");
export const isVersioned = (req: FastifyRequest) => (req.raw as unknown as Record<symbol, string | undefined>)[API_VERSION] === "v1";

/** Maps `/api/admin/v1/<path>` onto the admin routes and remembers that the caller used the public API. */
export function rewriteVersionedUrl(raw: { url?: string } & Record<symbol, unknown>): string {
  const url = raw.url ?? "/";
  const m = /^\/api\/admin\/v1(\/.*)?$/.exec(url.split("?")[0]!);
  if (!m || (m[1] ?? "").startsWith("/auth")) return url;
  raw[API_VERSION] = "v1";
  return "/api/admin" + url.slice("/api/admin/v1".length);
}

function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (typeof h !== "string" || !h.startsWith("Bearer ")) return null;
  return h.slice(7).trim() || null;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function actorOf(req: FastifyRequest): Actor {
  return {
    type: req.staff?.apiKeyId ? "api_key" : req.staff ? "staff" : "setup",
    id: req.staff?.id ?? null,
    ...(req.staff?.apiKeyId ? { apiKeyId: req.staff.apiKeyId } : {}),
    ip: req.ip,
    userAgent: req.headers["user-agent"] ?? null,
  };
}

/**
 * Requires a staff session (cookie) and, for mutating requests, a matching X-CSRF-Token header.
 * When the store enforces 2FA, staff without it can only reach routes marked `allowPendingTwoFactor`
 * (who am I, TOTP enrolment, sign out) until they set it up.
 */
export function requireStaff(deps: AppDeps, permission?: Permission, opts: { allowPendingTwoFactor?: boolean } = {}): onRequestAsyncHookHandler {
  return async function (req: FastifyRequest, _reply: FastifyReply) {
    const key = bearer(req);
    if (key) {
      // API keys only work on the versioned public API; they never need CSRF (no ambient credential).
      if (!isVersioned(req)) throw new AppError("unauthorized", "API keys are accepted on /api/admin/v1 only");
      const principal = await authenticateApiKey(deps, key, req.ip);
      if (!principal) throw new AppError("unauthorized", "Invalid, expired or revoked API key");
      if (opts.allowPendingTwoFactor) throw new AppError("forbidden", "Not available to API keys");
      if (permission && !hasPermission(principal.permissions, permission)) throw new AppError("forbidden", `This API key lacks the ${permission} scope`);
      req.staff = { id: principal.staffId, storeId: principal.storeId, permissions: principal.permissions, session: null, token: null, apiKeyId: principal.keyId };
      return;
    }
    const token = req.cookies[SESSION_COOKIE];
    const session = token ? await touchSession(deps.redis, token) : null;
    if (!token || !session) throw new AppError("unauthorized", "Sign in required");
    if (!SAFE_METHODS.has(req.method)) {
      const header = req.headers["x-csrf-token"];
      if (typeof header !== "string" || !safeEqual(header, session.csrf)) {
        throw new AppError("forbidden", "Missing or invalid CSRF token");
      }
    }
    const staff = await getStaff(deps.db, session.storeId, session.staffId);
    if (!staff || staff.disabledAt) throw new AppError("unauthorized", "Sign in required");
    if (!opts.allowPendingTwoFactor && (await twoFactorSetupRequired(deps.db, staff.storeId, staff))) {
      throw new AppError("forbidden", "Set up two-factor authentication to continue", { reason: "two_factor_required" });
    }
    const permissions = await permissionsFor(deps.db, staff.roleId);
    if (permission && !hasPermission(permissions, permission)) throw new AppError("forbidden", "You do not have permission to do that");
    req.staff = { id: staff.id, storeId: staff.storeId, permissions, session, token };
  };
}
