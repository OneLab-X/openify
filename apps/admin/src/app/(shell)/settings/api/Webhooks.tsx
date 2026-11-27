"use client";
import type { Schemas } from "@shopkit/sdk";
import { Alert, Badge, Button, Checkbox, Input, Label } from "@shopkit/ui";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api-client";

type Hook = Schemas["WebhookSubscription"];
type Delivery = Schemas["WebhookDelivery"];

export function Webhooks({ initial, topics, deliveries: initialDeliveries }: { initial: Hook[]; topics: string[]; deliveries: Delivery[] }) {
  const [hooks, setHooks] = useState(initial);
  const [deliveries, setDeliveries] = useState(initialDeliveries);
  const [url, setUrl] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refreshDeliveries() {
    const { data } = await api.GET("/api/admin/webhook-deliveries", { params: { query: { limit: 50 } } });
    if (data) setDeliveries(data.items);
  }
  async function create() {
    setError(null);
    const { data, error: err } = await api.POST("/api/admin/webhooks", { body: { url, topics: picked as never } });
    if (!data) return setError(errorMessage(err));
    setHooks([data.webhook, ...hooks]);
    setSecret(data.secret);
    setUrl("");
    setPicked([]);
  }
  async function toggle(h: Hook) {
    const { data, error: err } = await api.PUT("/api/admin/webhooks/{id}", { params: { path: { id: h.id } }, body: { url: h.url, topics: h.topics as never, enabled: !h.enabled } });
    if (!data) return setError(errorMessage(err));
    setHooks(hooks.map((x) => (x.id === h.id ? data : x)));
  }
  async function remove(id: string) {
    if (!confirm("Delete this webhook and its delivery log?")) return;
    await api.DELETE("/api/admin/webhooks/{id}", { params: { path: { id } } });
    setHooks(hooks.filter((h) => h.id !== id));
  }
  async function test(id: string) {
    const { data } = await api.POST("/api/admin/webhooks/{id}/test", { params: { path: { id } } });
    setNotice(data?.ok ? `Test delivered (HTTP ${data.status}).` : `Test failed: ${data?.error ?? `HTTP ${data?.status ?? "?"}`}`);
  }
  async function rotate(id: string) {
    const { data } = await api.POST("/api/admin/webhooks/{id}/rotate-secret", { params: { path: { id } } });
    if (data) setSecret(data.secret);
  }
  async function replayFailed(id: string) {
    const { data } = await api.POST("/api/admin/webhooks/{id}/replay-failed", { params: { path: { id } } });
    setNotice(`${data?.replayed ?? 0} failed deliveries queued again.`);
    await refreshDeliveries();
  }
  async function replay(id: string) {
    await api.POST("/api/admin/webhook-deliveries/{id}/replay", { params: { path: { id } } });
    setNotice("Delivery queued again.");
    await refreshDeliveries();
  }

  return (
    <div className="grid gap-4">
      {secret ? (
        <Alert>
          <p className="font-medium">Signing secret (shown once):</p>
          <code className="block break-all text-xs" data-testid="webhook-secret">
            {secret}
          </code>
        </Alert>
      ) : null}
      {notice ? <Alert>{notice}</Alert> : null}
      {error ? <Alert variant="error">{error}</Alert> : null}
      <form
        className="grid gap-3 rounded-md border p-3"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <div className="grid gap-1">
          <Label htmlFor="w-url">Endpoint URL</Label>
          <Input id="w-url" type="url" required value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/shopkit/webhooks" />
        </div>
        <fieldset className="grid grid-cols-2 gap-1 sm:grid-cols-3">
          <legend className="mb-1 text-sm font-medium">Topics</legend>
          {topics.map((t) => (
            <label key={t} className="flex items-center gap-2 text-sm">
              <Checkbox checked={picked.includes(t)} onChange={(e) => setPicked(e.target.checked ? [...picked, t] : picked.filter((p) => p !== t))} />
              {t}
            </label>
          ))}
        </fieldset>
        <div>
          <Button type="submit" disabled={!url || picked.length === 0}>
            Add webhook
          </Button>
        </div>
      </form>

      {hooks.map((h) => (
        <div key={h.id} className="grid gap-2 rounded-md border p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <code className="break-all">{h.url}</code>
            {h.enabled ? <Badge>Active</Badge> : <Badge>Disabled</Badge>}
          </div>
          <p className="text-xs text-muted-foreground">{h.topics.join(", ")}</p>
          {h.disabledReason ? <p className="text-xs text-destructive">{h.disabledReason}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => void toggle(h)}>
              {h.enabled ? "Disable" : "Enable"}
            </Button>
            <Button size="sm" variant="outline" onClick={() => void test(h.id)}>
              Send test
            </Button>
            <Button size="sm" variant="outline" onClick={() => void replayFailed(h.id)}>
              Replay failed
            </Button>
            <Button size="sm" variant="outline" onClick={() => void rotate(h.id)}>
              Rotate secret
            </Button>
            <Button size="sm" variant="outline" onClick={() => void remove(h.id)}>
              Delete
            </Button>
          </div>
        </div>
      ))}

      <div className="flex items-center justify-between">
        <h3 className="font-medium">Recent deliveries</h3>
        <Button size="sm" variant="outline" onClick={() => void refreshDeliveries()}>
          Refresh
        </Button>
      </div>
      <table className="w-full text-sm">
        <thead className="text-left text-muted-foreground">
          <tr>
            <th className="py-2">Topic</th>
            <th>Status</th>
            <th>Attempts</th>
            <th>Response</th>
            <th>When</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {deliveries.map((d) => (
            <tr key={d.id} className="border-t">
              <td className="py-2">
                {d.topic}
                {d.replayOf ? <span className="ml-1 text-xs text-muted-foreground">(replay)</span> : null}
              </td>
              <td>{d.status}</td>
              <td>{d.attempts}</td>
              <td className="text-xs">{d.responseStatus ?? d.error ?? "—"}</td>
              <td className="text-xs">{new Date(d.createdAt).toLocaleString()}</td>
              <td className="text-right">
                <Button size="sm" variant="outline" onClick={() => void replay(d.id)}>
                  Replay
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
