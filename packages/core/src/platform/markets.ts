import { and, eq, inArray, translations, type Executor } from "@shopkit/db";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import { currencyDigits } from "../catalog/csv.js";
import type { Actor, CoreDeps } from "../deps.js";
import { AppError } from "../errors.js";
import { getSetting } from "../settings.js";
import { getStore } from "../stores.js";

/**
 * Markets groundwork (Phase 6 item 5): display currencies with manual rates, and translations of
 * catalog/content fields and theme strings. Prices are converted for display only; carts, checkout,
 * orders and payments always use the store currency (the server stays the authority on money).
 */
export const TRANSLATABLE_FIELDS = {
  product: ["title", "descriptionHtml", "seoTitle", "seoDescription"],
  collection: ["title", "descriptionHtml", "seoTitle", "seoDescription"],
  page: ["title", "bodyHtml", "seoTitle", "seoDescription"],
  theme: [] as string[],
} as const;
export type TranslatableType = keyof typeof TRANSLATABLE_FIELDS;

export const localeSchema = z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/);

export async function marketsView(deps: Pick<CoreDeps, "db">, storeId: string) {
  const store = await getStore(deps.db, storeId);
  const cfg = await getSetting(deps.db, storeId, "markets.config");
  const base = store.currency ?? "USD";
  const locale = store.locale ?? "en";
  return {
    currency: base,
    currencies: [{ code: base, rate: 1 }, ...cfg.currencies.filter((c) => c.code !== base)],
    locale,
    locales: [locale, ...cfg.locales.filter((l) => l !== locale)],
  };
}

/** Converts minor units of `from` into minor units of `to` with a rate (to per 1 from). */
export function convertMinor(amount: number, from: string, to: string, rate: number): number {
  if (from === to) return amount;
  const major = amount / 10 ** currencyDigits(from);
  return Math.round(major * rate * 10 ** currencyDigits(to));
}

export const translationInput = z.object({
  /** Field → translated text; an empty string removes the translation. */
  fields: z.record(z.string().max(100), z.string().max(512_000)),
});

export async function saveTranslations(
  deps: CoreDeps,
  actor: Actor,
  storeId: string,
  locale: string,
  resourceType: TranslatableType,
  resourceId: string,
  input: z.input<typeof translationInput>,
): Promise<Record<string, string>> {
  const loc = localeSchema.parse(locale);
  const { fields } = translationInput.parse(input);
  const allowed = TRANSLATABLE_FIELDS[resourceType] as readonly string[];
  const bad = resourceType === "theme" ? [] : Object.keys(fields).filter((f) => !allowed.includes(f));
  if (bad.length) throw new AppError("validation_failed", `Not translatable: ${bad.join(", ")}`);
  await deps.db.transaction(async (tx) => {
    for (const [field, value] of Object.entries(fields)) {
      const key = and(eq(translations.storeId, storeId), eq(translations.locale, loc), eq(translations.resourceType, resourceType), eq(translations.resourceId, resourceId), eq(translations.field, field));
      if (value === "") await tx.delete(translations).where(key);
      else
        await tx
          .insert(translations)
          .values({ storeId, locale: loc, resourceType, resourceId, field, value })
          .onConflictDoUpdate({ target: [translations.storeId, translations.locale, translations.resourceType, translations.resourceId, translations.field], set: { value, updatedAt: new Date() } });
    }
    await writeAudit(tx, actor, { storeId, action: "translation.updated", resourceType, resourceId, metadata: { locale: loc, fields: Object.keys(fields) } });
  });
  return (await loadTranslations(deps.db, storeId, loc, resourceType, [resourceId])).get(resourceId) ?? {};
}

/** resourceId → field → value for one locale. */
export async function loadTranslations(db: Executor, storeId: string, locale: string, resourceType: TranslatableType, ids: string[]): Promise<Map<string, Record<string, string>>> {
  const out = new Map<string, Record<string, string>>();
  if (ids.length === 0) return out;
  const rows = await db
    .select()
    .from(translations)
    .where(and(eq(translations.storeId, storeId), eq(translations.locale, locale), eq(translations.resourceType, resourceType), inArray(translations.resourceId, ids)));
  for (const r of rows) out.set(r.resourceId, { ...out.get(r.resourceId), [r.field]: r.value });
  return out;
}

/**
 * Overlays translations onto storefront objects (`{ id, title, … }`) in place of the default text.
 * No-op for the store's own locale or when nothing is translated.
 */
export async function translateAll<T extends { id: string }>(deps: Pick<CoreDeps, "db">, storeId: string, locale: string | undefined, resourceType: TranslatableType, items: T[]): Promise<T[]> {
  if (!locale || items.length === 0) return items;
  const store = await getStore(deps.db, storeId);
  if (locale === (store.locale ?? "en")) return items;
  const map = await loadTranslations(deps.db, storeId, locale, resourceType, items.map((i) => i.id));
  return items.map((i) => {
    const t = map.get(i.id);
    if (!t) return i;
    const copy: Record<string, unknown> = { ...i };
    for (const [field, value] of Object.entries(t)) if (field in copy) copy[field] = value;
    return copy as T;
  });
}

export async function themeStrings(deps: Pick<CoreDeps, "db">, storeId: string, locale: string): Promise<Record<string, string>> {
  return (await loadTranslations(deps.db, storeId, locale, "theme", ["strings"])).get("strings") ?? {};
}
