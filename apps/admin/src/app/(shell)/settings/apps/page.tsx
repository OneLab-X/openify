import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@shopkit/ui";
import { serverApi } from "@/lib/api-server";
import { AppsManager } from "./AppsManager";

export default async function AppsSettingsPage() {
  const { data } = await (await serverApi()).GET("/api/admin/apps");
  if (!data) return <p>You do not have access to this page.</p>;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Apps</CardTitle>
        <CardDescription>
          Apps are packages in the server&apos;s apps folder (<code>pnpm shopkit apps:add &lt;folder&gt;</code>). They run inside Shopkit, so install only apps you trust; the
          permissions below control what they can reach through Shopkit.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <AppsManager initial={data.apps} errors={data.errors} />
      </CardContent>
    </Card>
  );
}
