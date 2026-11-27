import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@shopkit/ui";
import { serverApi } from "@/lib/api-server";
import { BackupsPanel } from "./BackupsPanel";

export default async function BackupsPage() {
  const { data } = await (await serverApi()).GET("/api/admin/backups");
  if (!data) return <p>You do not have access to this page.</p>;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Backups</CardTitle>
        <CardDescription>
          Database dump and media manifest, stored with your active storage provider under <code>backups/</code>. Keep a copy elsewhere, and keep your <code>.env</code>{" "}
          (the master key is not in the backup). Restore with <code>pnpm shopkit backup:restore &lt;folder&gt; --yes</code> — see docs/BACKUPS.md.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <BackupsPanel initial={data.backups} config={data.config} />
      </CardContent>
    </Card>
  );
}
