import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@shopkit/ui";
import { serverApi } from "@/lib/api-server";
import { MarketsForm } from "./MarketsForm";
import { TranslationsEditor } from "./TranslationsEditor";

export default async function MarketsPage() {
  const api = await serverApi();
  const [{ data: settings }, me] = await Promise.all([api.GET("/api/admin/settings"), api.GET("/api/admin/auth/me")]);
  if (!settings || !me.data) return <p>You do not have access to this page.</p>;
  const markets = settings.markets ?? { currencies: [], locales: [] };
  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Currencies and languages</CardTitle>
          <CardDescription>
            Shoppers can view prices in extra currencies using your rates. Checkout always charges {me.data.store.currency ?? "your store currency"}; the converted
            prices are for display.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <MarketsForm initial={markets} baseCurrency={me.data.store.currency ?? "USD"} baseLocale={me.data.store.locale ?? "en"} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Translations</CardTitle>
          <CardDescription>Translate product, collection and page text, and theme strings (e.g. header.search), for each extra language.</CardDescription>
        </CardHeader>
        <CardContent>
          <TranslationsEditor locales={markets.locales} />
        </CardContent>
      </Card>
    </div>
  );
}
