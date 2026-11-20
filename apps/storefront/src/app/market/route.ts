import { NextResponse, type NextRequest } from "next/server";
import { CURRENCY_COOKIE, LOCALE_COOKIE, getMarkets } from "@/lib/market";

/** Sets the shopper's display currency / locale (cookies) and goes back to where they were. */
export async function GET(req: NextRequest) {
  const m = await getMarkets();
  const currency = req.nextUrl.searchParams.get("currency");
  const locale = req.nextUrl.searchParams.get("locale");
  const back = req.nextUrl.searchParams.get("back") ?? "/";
  const target = back.startsWith("/") && !back.startsWith("//") ? back : "/";
  const res = NextResponse.redirect(new URL(target, process.env.PUBLIC_URL ?? req.nextUrl.origin), 303);
  const opts = { path: "/", sameSite: "lax" as const, maxAge: 60 * 60 * 24 * 365, httpOnly: false };
  if (currency && m?.currencies.some((c) => c.code === currency)) res.cookies.set(CURRENCY_COOKIE, currency, opts);
  if (locale && m?.locales.includes(locale)) res.cookies.set(LOCALE_COOKIE, locale, opts);
  return res;
}
