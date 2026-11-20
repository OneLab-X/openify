"use client";
import type { Schemas } from "@shopkit/sdk";
import { Alert, Badge, Button, Checkbox, Input, Label } from "@shopkit/ui";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api-client";

type Backup = Schemas["Backup"];
interface Config {
  enabled: boolean;
  intervalHours: number;
  retain: number;
}

const size = (n: number | null) => (n == null ? "—" : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1e3)} kB`);

export function BackupsPanel({ initial, config }: { initial: Backup[]; config: Config }) {
  const [rows, setRows] = useState(initial);
  const [cfg, setCfg] = useState(config);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function refresh() {
    const { data } = await api.GET("/api/admin/backups");
    if (data) setRows(data.backups);
  }
  async function start() {
    const { data, error } = await api.POST("/api/admin/backups");
    if (!data) return setMsg({ ok: false, text: errorMessage(error) });
    setRows([data, ...rows]);
    setMsg({ ok: true, text: "Backup started. Refresh in a minute." });
  }
  async function save() {
    const { error } = await api.PUT("/api/admin/settings/{key}", { params: { path: { key: "backups.config" } }, body: { value: cfg } });
    setMsg(error ? { ok: false, text: errorMessage(error) } : { ok: true, text: "Schedule saved." });
  }

  return (
    <div className="grid gap-4">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={cfg.enabled} onChange={(e) => setCfg({ ...cfg, enabled: e.target.checked })} /> Scheduled backups
        </label>
        <div className="grid gap-1">
          <Label htmlFor="b-every">Every (hours)</Label>
          <Input id="b-every" type="number" min={1} className="w-24" value={cfg.intervalHours} onChange={(e) => setCfg({ ...cfg, intervalHours: Number(e.target.value) })} />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="b-keep">Keep</Label>
          <Input id="b-keep" type="number" min={1} className="w-24" value={cfg.retain} onChange={(e) => setCfg({ ...cfg, retain: Number(e.target.value) })} />
        </div>
        <Button type="submit" variant="outline">
          Save schedule
        </Button>
        <Button type="button" onClick={() => void start()}>
          Back up now
        </Button>
        <Button type="button" variant="outline" onClick={() => void refresh()}>
          Refresh
        </Button>
      </form>
      {msg ? <Alert variant={msg.ok ? "success" : "error"}>{msg.text}</Alert> : null}
      <table className="w-full text-sm">
        <thead className="text-left text-muted-foreground">
          <tr>
            <th className="py-2">Started</th>
            <th>Status</th>
            <th>Database</th>
            <th>Media</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((b) => (
            <tr key={b.id} className="border-t align-top">
              <td className="py-2">
                {new Date(b.startedAt).toLocaleString()} <span className="text-xs text-muted-foreground">({b.trigger})</span>
              </td>
              <td>
                <Badge>{b.status}</Badge>
                {b.error ? <p className="text-xs text-destructive">{b.error}</p> : null}
              </td>
              <td>{size(b.dbBytes)}</td>
              <td>{b.mediaCount ?? "—"}</td>
              <td className="space-x-3 text-right">
                {b.status === "completed" ? (
                  <>
                    <a className="underline" href={`/api/admin/backups/${b.id}/files/db.dump`}>
                      db.dump
                    </a>
                    <a className="underline" href={`/api/admin/backups/${b.id}/files/manifest.json`}>
                      manifest
                    </a>
                  </>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
