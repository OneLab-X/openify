/**
 * The public OpenAPI document served at /api/docs and /api/openapi.json (SPEC §9): the Admin API
 * under its versioned path `/api/admin/v1` (API key or staff session), plus the Storefront API.
 * Setup, sign-in and inbound provider webhooks are internal and left out. The full spec that
 * `packages/sdk` is generated from stays unversioned, since the admin UI calls `/api/admin/*`.
 */
type Spec = { paths?: Record<string, Record<string, Record<string, unknown>>>; components?: Record<string, unknown>; info?: Record<string, unknown> } & Record<string, unknown>;

const INTERNAL = [/^\/api\/setup\//, /^\/api\/admin\/auth\//, /^\/api\/webhooks\//, /^\/api\/internal\//];

export function publicSpec(spec: Spec): Spec {
  const paths: NonNullable<Spec["paths"]> = {};
  for (const [path, ops] of Object.entries(spec.paths ?? {})) {
    if (INTERNAL.some((r) => r.test(path))) continue;
    if (path.startsWith("/api/admin/")) {
      const versioned = "/api/admin/v1" + path.slice("/api/admin".length);
      paths[versioned] = Object.fromEntries(
        Object.entries(ops).map(([method, op]) => [method, { ...op, security: [{ apiKey: [] }, { staffSession: [] }] }]),
      );
    } else if (path.startsWith("/api/storefront/")) {
      paths[path] = ops;
    }
  }
  const components = (spec.components ?? {});
  return {
    ...spec,
    info: {
      ...spec.info,
      title: "Shopkit API",
      version: "v1",
      description:
        "Admin API (`/api/admin/v1`) and Storefront API. Authenticate admin calls with `Authorization: Bearer shpk_…` " +
        "(create keys in Admin → Settings → API & webhooks; each key has scopes and a per-minute rate limit). " +
        "Rate-limited responses return 429 with `retry-after`.",
    },
    paths,
    components: {
      ...components,
      securitySchemes: {
        apiKey: { type: "http", scheme: "bearer", bearerFormat: "shpk_<prefix>_<secret>" },
        staffSession: { type: "apiKey", in: "cookie", name: "sk_session" },
      },
    },
  };
}
