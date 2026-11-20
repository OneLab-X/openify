"use client";
import type { Schemas } from "@shopkit/sdk";
import { Alert, Badge, Button } from "@shopkit/ui";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api-client";

type AppRow = Schemas["AppListing"];

const DESCRIBE: Record<string, string> = {
  "provides:payment": "Add a payment method",
  "provides:storage": "Add a storage provider",
  "provides:email": "Add an email provider",
  "provides:analytics": "Add an analytics provider",
  "provides:shipping": "Add a shipping provider",
  "provides:admin_pages": "Show pages in your admin",
  "provides:storefront_sections": "Offer sections for your theme",
  "provides:webhooks": "Receive store events (orders, products, customers)",
};
const describe = (p: string) => DESCRIBE[p] ?? `Admin API: ${p.replace(":", " → ")}`;

export function AppsManager({ initial, errors }: { initial: AppRow[]; errors: { source: string; error: string }[] }) {
  const router = useRouter();
  const [apps, setApps] = useState(initial);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function install(a: AppRow) {
    setError(null);
    const { data, error: err } = await api.POST("/api/admin/apps/{key}/install", { params: { path: { key: a.key } }, body: { permissions: a.permissions } });
    if (!data) return setError(errorMessage(err));
    setSecret(data.appSecret);
    setReviewing(null);
    setApps(apps.map((x) => (x.key === a.key ? { ...x, installed: true, installedVersion: a.version } : x)));
    router.refresh();
  }
  async function uninstall(a: AppRow) {
    if (!confirm(`Uninstall ${a.name}? Its payment methods, pages and webhooks stop working.`)) return;
    const { error: err } = await api.POST("/api/admin/apps/{key}/uninstall", { params: { path: { key: a.key } } });
    if (err) return setError(errorMessage(err));
    setApps(apps.map((x) => (x.key === a.key ? { ...x, installed: false } : x)));
    router.refresh();
  }

  return (
    <div className="grid gap-4">
      {secret ? (
        <Alert>
          <p className="font-medium">App installed. App secret (for apps with an external server; shown once):</p>
          <code className="block break-all text-xs">{secret}</code>
        </Alert>
      ) : null}
      {error ? <Alert variant="error">{error}</Alert> : null}
      {errors.map((e) => (
        <Alert key={e.source} variant="error">
          Could not load {e.source}: {e.error}
        </Alert>
      ))}
      {apps.length === 0 ? <p className="text-sm text-muted-foreground">No app packages found.</p> : null}
      {apps.map((a) => (
        <div key={a.key} className="grid gap-2 rounded-md border p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-medium">
                {a.name} <span className="text-xs text-muted-foreground">v{a.version}</span>
              </p>
              {a.description ? <p className="text-sm text-muted-foreground">{a.description}</p> : null}
            </div>
            {a.installed ? <Badge>Installed</Badge> : !a.available ? <Badge>Package missing</Badge> : null}
          </div>
          {reviewing === a.key ? (
            <div className="grid gap-2 rounded-md bg-muted p-3 text-sm" role="dialog" aria-label={`Permissions for ${a.name}`}>
              <p className="font-medium">{a.name} asks to:</p>
              <ul className="list-disc pl-5">
                {a.permissions.map((p) => (
                  <li key={p}>{describe(p)}</li>
                ))}
              </ul>
              <div className="flex gap-2">
                <Button size="sm" onClick={() => void install(a)}>
                  Approve and install
                </Button>
                <Button size="sm" variant="outline" onClick={() => setReviewing(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <div>
              {a.installed ? (
                <Button size="sm" variant="outline" onClick={() => void uninstall(a)}>
                  Uninstall
                </Button>
              ) : a.available ? (
                <Button size="sm" onClick={() => setReviewing(a.key)}>
                  Install
                </Button>
              ) : null}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
