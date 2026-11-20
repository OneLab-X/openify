import { market } from "@/lib/market";

const label = (locale: string) => {
  try {
    return new Intl.DisplayNames([locale], { type: "language" }).of(locale) ?? locale;
  } catch {
    return locale;
  }
};

/** Display currency / language picker (markets groundwork). A plain GET form: works without JS. */
export async function MarketSwitcher() {
  const { markets, display, locale } = await market();
  if (!markets || (markets.currencies.length < 2 && markets.locales.length < 2)) return null;
  return (
    <form action="/market" method="get" className="hidden items-center gap-1 text-sm md:flex">
      {markets.currencies.length > 1 ? (
        <>
          <label htmlFor="sk-currency" className="sr-only">
            Currency
          </label>
          <select id="sk-currency" name="currency" defaultValue={display?.code ?? markets.currency} className="sk-input h-9 px-2">
            {markets.currencies.map((c) => (
              <option key={c.code} value={c.code}>
                {c.code}
              </option>
            ))}
          </select>
        </>
      ) : null}
      {markets.locales.length > 1 ? (
        <>
          <label htmlFor="sk-locale" className="sr-only">
            Language
          </label>
          <select id="sk-locale" name="locale" defaultValue={locale ?? markets.locale} className="sk-input h-9 px-2">
            {markets.locales.map((l) => (
              <option key={l} value={l}>
                {label(l)}
              </option>
            ))}
          </select>
        </>
      ) : null}
      <button type="submit" className="sk-input h-9 px-2">
        Set
      </button>
    </form>
  );
}
