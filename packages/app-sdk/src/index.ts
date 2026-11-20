import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { ProviderDefinition } from "@shopkit/providers";
import { ProviderError, WebhookSignatureError } from "@shopkit/providers";
import { z } from "zod";

/**
 * Shopkit apps (SPEC §16 Phase 6). An app is an npm package whose package.json has a `shopkit`
 * manifest and whose entry module default-exports `defineApp((sdk) => ({ … }))`. Apps run inside
 * the api and worker processes, so they get their libraries (zod, error classes, signing helpers)
 * from the `sdk` argument and need no dependencies of their own.
 */

/** Permission strings an app may request: Admin API scopes plus what it provides. */
export const appManifestSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,48}$/, "lowercase letters, digits and dashes"),
  name: z.string().min(1).max(80),
  version: z.string().min(1).max(40),
  description: z.string().max(500).optional(),
  author: z.string().max(120).optional(),
  homepage: z.url().optional(),
  /** Entry module relative to the package root (defaults to package.json "main"). */
  entry: z.string().optional(),
  /** Admin API scopes (e.g. "orders:read") plus capabilities such as "provides:payment". */
  permissions: z.array(z.string().regex(/^[a-z_]+:[a-z_]+$/)).default([]),
});
export type AppManifest = z.infer<typeof appManifestSchema>;

/** Capability permissions: an app must request `provides:<kind>` to register a provider of that kind. */
export const CAPABILITY_PERMISSIONS = [
  "provides:payment",
  "provides:storage",
  "provides:email",
  "provides:analytics",
  "provides:shipping",
  "provides:admin_pages",
  "provides:storefront_sections",
  "provides:webhooks",
] as const;

export interface AppSessionClaims {
  /** Issuer: the shop's public URL. */
  iss: string;
  /** Audience: the app id. */
  aud: string;
  /** Staff member who opened the page. */
  sub: string;
  store: string;
  /** Permissions granted to the app at install. */
  perms: string[];
  iat: number;
  exp: number;
  jti: string;
}

const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** Signs an HS256 JWT with the installation's app secret. */
export function signSessionToken(secret: string, claims: Omit<AppSessionClaims, "iat" | "exp" | "jti">, ttlSeconds = 300, nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000);
  const body: AppSessionClaims = { ...claims, iat, exp: iat + ttlSeconds, jti: randomUUID() };
  const unsigned = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64(JSON.stringify(body))}`;
  return `${unsigned}.${createHmac("sha256", secret).update(unsigned).digest("base64url")}`;
}

/** Verifies a session token (signature, audience, expiry). Returns null when invalid. */
export function verifySessionToken(token: string, secret: string, opts: { audience?: string; nowMs?: number } = {}): AppSessionClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  const expected = createHmac("sha256", secret).update(`${h}.${p}`).digest();
  const given = Buffer.from(s, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const header = JSON.parse(Buffer.from(h, "base64url").toString()) as { alg?: string };
    if (header.alg !== "HS256") return null;
    const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as AppSessionClaims;
    const nowS = Math.floor((opts.nowMs ?? Date.now()) / 1000);
    if (typeof claims.exp !== "number" || claims.exp < nowS) return null;
    if (opts.audience && claims.aud !== opts.audience) return null;
    return claims;
  } catch {
    return null;
  }
}

/** Checks an outgoing-webhook `X-Shopkit-Signature: t=…,v1=…` header (5-minute tolerance). */
export function verifyWebhookSignature(secret: string, body: string, header: string, nowMs = Date.now()): boolean {
  const parts = Object.fromEntries(header.split(",").map((x) => x.split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1 || Math.abs(Math.floor(nowMs / 1000) - t) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Calls the Admin API (`/api/admin/v1/...`) with the app's own scoped key. */
export interface AdminApiClient {
  request<T = unknown>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<{ status: number; data: T }>;
}

export interface AppRuntimeContext {
  app: AppManifest;
  storeId: string;
  /** Shop public URL (e.g. https://shop.example.com). */
  publicUrl: string;
  /** Base URL of this app's routes: `${publicUrl}/api/apps/<id>/r`. */
  routesUrl: string;
  admin: AdminApiClient;
  log: { info(obj: object | string, msg?: string): void; warn(obj: object | string, msg?: string): void };
}

export interface AppRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  /** Verified session (staff opened an admin page) or null for public routes. */
  session: AppSessionClaims | null;
}

export interface AppResponse {
  status?: number;
  headers?: Record<string, string>;
  /** HTML/text string, or a JSON-serialisable value. */
  body?: unknown;
}

export interface AppAdminPage {
  slug: string;
  title: string;
  /** Rendered in-process (served from /api/apps/<id>/admin/<slug>). */
  render?: (ctx: AppRuntimeContext & { session: AppSessionClaims; query: Record<string, string> }) => Promise<string> | string;
  /** Or an external URL; Shopkit appends `?shopkit_session=<token>` (verify it with your app secret). */
  url?: string;
}

export interface AppRoute {
  method: "GET" | "POST";
  /** Path below /api/apps/<id>/r, e.g. "/pay". */
  path: string;
  /** Public routes need no session token (e.g. a payment page the shopper is sent to). */
  public?: boolean;
  handler: (req: AppRequest, ctx: AppRuntimeContext) => Promise<AppResponse> | AppResponse;
}

export interface AppStorefrontSection {
  type: string;
  name: string;
  /** Rendered server-side; Shopkit sanitises the HTML before it reaches the page. */
  render: (settings: Record<string, unknown>, ctx: AppRuntimeContext) => Promise<string> | string;
}

export type AppWebhookHandler = (payload: Record<string, unknown>, ctx: AppRuntimeContext) => Promise<void> | void;

export interface AppDefinition {
  providers?: ProviderDefinition[];
  adminPages?: AppAdminPage[];
  routes?: AppRoute[];
  storefrontSections?: AppStorefrontSection[];
  /** Topic → handler, delivered with the same retries and log as HTTP webhooks. */
  webhooks?: Record<string, AppWebhookHandler>;
}

export interface AppSdk {
  z: typeof z;
  ProviderError: typeof ProviderError;
  WebhookSignatureError: typeof WebhookSignatureError;
  hmacHex(secret: string, value: string): string;
  safeEqual(a: string, b: string): boolean;
}

export const appSdk: AppSdk = {
  z,
  ProviderError,
  WebhookSignatureError,
  hmacHex: (secret, value) => createHmac("sha256", secret).update(value).digest("hex"),
  safeEqual: (a, b) => {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  },
};

export type AppFactory = (sdk: AppSdk) => AppDefinition;

/** Identity helper for typed app modules: `export default defineApp((sdk) => ({ … }))`. */
export function defineApp(factory: AppFactory): AppFactory {
  return factory;
}
