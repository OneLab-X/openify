import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@shopkit/ui";
import { serverApi } from "@/lib/api-server";
import { ApiKeys } from "./ApiKeys";
import { Webhooks } from "./Webhooks";

export default async function ApiSettingsPage() {
  const api = await serverApi();
  const [keys, hooks, deliveries] = await Promise.all([
    api.GET("/api/admin/api-keys"),
    api.GET("/api/admin/webhooks"),
    api.GET("/api/admin/webhook-deliveries", { params: { query: { limit: 50 } } }),
  ]);
  if (!keys.data || !hooks.data) return <p>You do not have access to this page.</p>;
  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Admin API keys</CardTitle>
          <CardDescription>
            Keys call the versioned Admin API at <code>/api/admin/v1</code> with <code>Authorization: Bearer …</code>. See the{" "}
            <a className="underline" href="/api/docs" target="_blank" rel="noreferrer">
              API reference
            </a>
            .
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ApiKeys initial={keys.data.keys} scopes={keys.data.scopes} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Webhooks</CardTitle>
          <CardDescription>
            Each delivery is signed: <code>X-Shopkit-Signature: t=&lt;unix&gt;,v1=&lt;HMAC-SHA256(secret, &quot;t.body&quot;)&gt;</code>. Failed deliveries retry with backoff
            for about 6 hours; a webhook that keeps failing is turned off.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Webhooks initial={hooks.data.webhooks} topics={hooks.data.topics} deliveries={deliveries.data?.items ?? []} />
        </CardContent>
      </Card>
    </div>
  );
}
