"use client";
import type { Schemas } from "@shopkit/sdk";
import { Alert, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Checkbox, Input, Label } from "@shopkit/ui";
import { useState } from "react";
import { api, errorMessage, uploadFile } from "@/lib/api-client";
import { JobRow, useJobs } from "@/components/catalog/JobsPanel";

type Job = Schemas["Job"];
const RESOURCES = ["products", "collections", "customers", "orders", "pages"] as const;

export function ImportsPanel({ initial }: { initial: Job[] }) {
  const [jobs, setJobs] = useJobs(initial);
  const [domain, setDomain] = useState("");
  const [token, setToken] = useState("");
  const [resources, setResources] = useState<string[]>([...RESOURCES]);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function shopify() {
    setBusy(true);
    setMsg(null);
    const { data, error } = await api.POST("/api/admin/imports/shopify", { body: { shopDomain: domain, accessToken: token, resources: resources as never } });
    setBusy(false);
    if (!data) return setMsg({ ok: false, text: errorMessage(error) });
    setToken("");
    setJobs((cur) => [data, ...cur]);
    setMsg({ ok: true, text: "Shopify import started. You can leave this page." });
  }
  async function woo() {
    if (!file) return;
    setBusy(true);
    setMsg(null);
    const res = await uploadFile("/api/admin/imports/woocommerce", file);
    setBusy(false);
    if (!res.data) return setMsg({ ok: false, text: errorMessage(res.error) });
    setJobs((cur) => [res.data as unknown as Job, ...cur]);
    setMsg({ ok: true, text: "WooCommerce import started." });
  }

  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Import from Shopify</CardTitle>
          <CardDescription>
            In Shopify, create a custom app with read access to products, customers, orders and online store pages, then paste its Admin API access token. The token is
            encrypted and discarded when the import finishes. Re-running an import updates what it imported before.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void shopify();
            }}
          >
            <div className="grid gap-1">
              <Label htmlFor="sh-domain">Shop domain</Label>
              <Input id="sh-domain" required placeholder="my-shop.myshopify.com" value={domain} onChange={(e) => setDomain(e.target.value)} />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="sh-token">Admin API access token</Label>
              <Input id="sh-token" required type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
            </div>
            <fieldset className="flex flex-wrap gap-4">
              <legend className="mb-1 text-sm font-medium">What to import</legend>
              {RESOURCES.map((r) => (
                <label key={r} className="flex items-center gap-2 text-sm capitalize">
                  <Checkbox checked={resources.includes(r)} onChange={(e) => setResources(e.target.checked ? [...resources, r] : resources.filter((x) => x !== r))} />
                  {r}
                </label>
              ))}
            </fieldset>
            <Button type="submit" disabled={busy || !domain || !token || resources.length === 0} className="justify-self-start">
              Start Shopify import
            </Button>
          </form>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Import from WooCommerce</CardTitle>
          <CardDescription>Upload the CSV from WooCommerce → Products → Export (simple and variable products, images by URL).</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          <input type="file" accept=".csv,text/csv" aria-label="WooCommerce CSV file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <Button onClick={() => void woo()} disabled={!file || busy} className="justify-self-start">
            Start WooCommerce import
          </Button>
        </CardContent>
      </Card>
      {msg ? <Alert variant={msg.ok ? "success" : "error"}>{msg.text}</Alert> : null}
      <Card>
        <CardHeader>
          <CardTitle>Import history</CardTitle>
        </CardHeader>
        <CardContent>
          {jobs.length ? (
            <ul aria-label="Imports">
              {jobs.map((j) => (
                <JobRow key={j.id} job={j} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">No imports yet.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
