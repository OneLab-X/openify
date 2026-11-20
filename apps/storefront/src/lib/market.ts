import { cookies } from "next/headers";
import { cache } from "react";
import * as base from "./index";

/**
 * Markets groundwork (Phase 6): the shopper's display currency and locale come from cookies set by
 * /market. Catalog reads ask the API for translated text (`?locale=`) and convert prices for
 * display with the merchant's manual rates. Cart, checkout and payment stay in the store currency.
 */
export const CURRENCY_COOKIE = "sk_currency";
export const LOCALE_COOKIE = "sk_locale";

export interface Markets {
  currency: string;
  currencies: { code: string; rate: number }[];
  locale: string;
  locales: string[];
}

export const getMarkets = cache(async (): Promise<Markets | null> => {
  try {
    const { data } = await base.content(["store"]).GET("/api/storefront/markets");
    return data ?? null;
  } catch {
    return null;
  }
});

export const market = cache(async () => {
  const m = await getMarkets();
  const jar = await cookies();
  const wanted = jar.get(CURRENCY_COOKIE)?.value;
  const display = m?.currencies.find((c) => c.code === wanted && c.code !== m.currency) ?? null;
  const loc = jar.get(LOCALE_COOKIE)?.value;
  const locale = m && loc && m.locales.includes(loc) && loc !== m.locale ? loc : undefined;
  return { markets: m, display, locale };
});

const MONEY_KEYS = new Set(["price", "compareAtPrice", "priceMin", "priceMax", "compareAtPriceMax", "compareAtPriceMin"]);

function convert(minor: number, from: string, to: string, rate: number) {
  const major = minor / 10 ** base.currencyDigits(from);
  return Math.round(major * rate * 10 ** base.currencyDigits(to));
}

/** Deep copy with money fields of `from`-currency objects converted to the display currency. */
function present<T>(value: T, from: string, display: { code: string; rate: number } | null, inMoney = false): T {
  if (!display || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => present(v as unknown, from, display, inMoney)) as T;
  const obj = value as Record<string, unknown>;
  const money = inMoney || obj.currency === from;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (money && MONEY_KEYS.has(k) && typeof v === "number") out[k] = convert(v, from, display.code, display.rate);
    else if (money && k === "currency" && v === from) out[k] = display.code;
    else out[k] = present(v, from, display, money);
  }
  return out as T;
}

async function shown<T>(load: (locale: string | undefined) => Promise<T>): Promise<T> {
  const { markets, display, locale } = await market();
  const data = await load(locale);
  return markets ? present(data, markets.currency, display) : data;
}

export const listProducts = (query: base.ListQuery = {}) => shown((locale) => base.listProducts({ ...query, ...(locale ? { locale } : {}) }));
export const getProduct = (handle: string) => shown((locale) => base.getProduct(handle, locale));
export const getCollection = (handle: string) => shown((locale) => base.getCollection(handle, locale));
export const listCollectionProducts = (handle: string, query: base.ListQuery = {}) =>
  shown((locale) => base.listCollectionProducts(handle, { ...query, ...(locale ? { locale } : {}) }));
export const search = (q: string, cursor?: string) => shown(() => base.search(q, cursor));
export const getPage = (handle: string, kind: "page" | "policy") => shown((locale) => base.getPage(handle, kind, locale));

/** Theme strings for the shopper's locale (empty for the store's own locale). */
export const themeStrings = cache(async (): Promise<Record<string, string>> => {
  const { locale } = await market();
  if (!locale) return {};
  try {
    const { data } = await base.content(["store", "theme"]).GET("/api/storefront/translations/{locale}/theme", { params: { path: { locale } } });
    return data?.strings ?? {};
  } catch {
    return {};
  }
});
