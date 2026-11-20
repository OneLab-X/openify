import { z } from "zod";

/** Process configuration. Merchant/provider secrets are never read from env (SPEC §6). */
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(4000),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  /** Optional streaming replica for storefront catalog reads (docs/SCALING.md). */
  DATABASE_REPLICA_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),
  PUBLIC_URL: z.url().transform((u) => u.replace(/\/$/, "")),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),
  REVALIDATE_SECRET: z.string().min(16).optional(),
  SHOPKIT_DATA_DIR: z.string().default("./data"),
  /** Folder of app packages (one per sub-folder); defaults to <SHOPKIT_DATA_DIR>/apps. */
  SHOPKIT_APPS_DIR: z.string().optional(),
  /** Optional Meilisearch (compose profile `meilisearch`); Postgres full-text is used without it. */
  MEILISEARCH_URL: z.preprocess((v) => (v === "" ? undefined : v), z.url().optional()),
  MEILISEARCH_API_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),
  /**
   * e2e only: local payment sandbox that test-mode Razorpay/Stripe/… adapters call instead of the
   * providers' sandboxes (live mode ignores it). Internal URL for the API, public URL for browsers.
   */
  PAYMENT_SANDBOX_URL: z.preprocess((v) => (v === "" ? undefined : v), z.url().optional()),
  PAYMENT_SANDBOX_PUBLIC_URL: z.preprocess((v) => (v === "" ? undefined : v), z.url().optional()),
  /** Test stacks only: outgoing webhooks and app URLs may target private addresses (SSRF guard off). */
  OUTBOUND_ALLOW_PRIVATE_URLS: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  /** Optional bearer token for GET /metrics (the endpoint is not routed by Caddy). */
  METRICS_TOKEN: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(16).optional()),
  /** Requests per minute per client IP (Admin API keys have their own per-key limit). */
  RATE_LIMIT_PER_IP: z.coerce.number().int().min(10).default(600),
  TRUST_PROXY: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
});
export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${lines}`);
  }
  return parsed.data;
}

export const secureCookies = (config: Config) => config.PUBLIC_URL.startsWith("https://");
