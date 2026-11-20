"use client";
import type { Schemas } from "@shopkit/sdk";
import { Alert, Badge, Button, Checkbox, Input, Label } from "@shopkit/ui";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api-client";

type Key = Schemas["ApiKey"];

export function ApiKeys({ initial, scopes }: { initial: Key[]; scopes: string[] }) {
  const [keys, setKeys] = useState(initial);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [limit, setLimit] = useState(120);
  const [expires, setExpires] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function create() {
    setError(null);
    const { data, error: err } = await api.POST("/api/admin/api-keys", {
      body: { name, scopes: picked as never, rateLimitPerMinute: limit, ...(expires ? { expiresAt: new Date(`${expires}T23:59:59`).toISOString() as never } : {}) },
    });
    if (!data) return setError(errorMessage(err));
    setShown(data.key);
    setKeys([data.apiKey, ...keys]);
    setName("");
    setPicked([]);
  }
  async function revoke(id: string) {
    if (!confirm("Revoke this key? Apps using it stop working immediately.")) return;
    const { error: err } = await api.DELETE("/api/admin/api-keys/{id}", { params: { path: { id } } });
    if (err) return setError(errorMessage(err));
    setKeys(keys.map((k) => (k.id === id ? { ...k, revokedAt: new Date().toISOString() } : k)));
  }

  return (
    <div className="grid gap-4">
      {shown ? (
        <Alert>
          <p className="font-medium">Copy this key now. It won&apos;t be shown again.</p>
          <code className="mt-1 block break-all text-xs" data-testid="new-api-key">
            {shown}
          </code>
        </Alert>
      ) : null}
      {error ? <Alert variant="error">{error}</Alert> : null}
      <form
        className="grid gap-3 rounded-md border p-3"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <div className="flex flex-wrap gap-3">
          <div className="grid gap-1">
            <Label htmlFor="k-name">Key name</Label>
            <Input id="k-name" value={name} onChange={(e) => setName(e.target.value)} required placeholder="ERP sync" />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="k-limit">Requests / minute</Label>
            <Input id="k-limit" type="number" min={1} max={10000} className="w-32" value={limit} onChange={(e) => setLimit(Number(e.target.value))} />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="k-exp">Expires (optional)</Label>
            <Input id="k-exp" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
          </div>
        </div>
        <fieldset className="grid grid-cols-2 gap-1 sm:grid-cols-3">
          <legend className="mb-1 text-sm font-medium">Scopes</legend>
          {scopes.map((s) => (
            <label key={s} className="flex items-center gap-2 text-sm">
              <Checkbox checked={picked.includes(s)} onChange={(e) => setPicked(e.target.checked ? [...picked, s] : picked.filter((p) => p !== s))} />
              {s}
            </label>
          ))}
        </fieldset>
        <div>
          <Button type="submit" disabled={!name || picked.length === 0}>
            Create key
          </Button>
        </div>
      </form>
      <table className="w-full text-sm">
        <thead className="text-left text-muted-foreground">
          <tr>
            <th className="py-2">Name</th>
            <th>Key</th>
            <th>Scopes</th>
            <th>Last used</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {keys.map((k) => (
            <tr key={k.id} className="border-t align-top">
              <td className="py-2">{k.name}</td>
              <td>
                <code>shpk_{k.prefix}_…</code>
              </td>
              <td className="max-w-xs text-xs">{k.scopes.join(", ")}</td>
              <td className="text-xs">{k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : "Never"}</td>
              <td className="text-right">
                {k.revokedAt ? (
                  <Badge>Revoked</Badge>
                ) : k.expiresAt && new Date(k.expiresAt) < new Date() ? (
                  <Badge>Expired</Badge>
                ) : (
                  <Button variant="outline" size="sm" onClick={() => void revoke(k.id)}>
                    Revoke
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
