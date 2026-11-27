"use client";
import { Alert, Button, Input, Label } from "@shopkit/ui";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api-client";

interface Markets {
  currencies: { code: string; rate: number }[];
  locales: string[];
}

export function MarketsForm({ initial, baseCurrency, baseLocale }: { initial: Markets; baseCurrency: string; baseLocale: string }) {
  const [rows, setRows] = useState(initial.currencies.map((c) => ({ code: c.code, rate: String(c.rate) })));
  const [locales, setLocales] = useState(initial.locales.join(", "));
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function save() {
    setMsg(null);
    const value = {
      currencies: rows.filter((r) => r.code.trim()).map((r) => ({ code: r.code.trim().toUpperCase(), rate: Number(r.rate) })),
      locales: locales
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean),
    };
    const { error } = await api.PUT("/api/admin/settings/{key}", { params: { path: { key: "markets.config" } }, body: { value } });
    setMsg(error ? { ok: false, text: errorMessage(error) } : { ok: true, text: "Saved." });
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <fieldset className="grid gap-2">
        <legend className="text-sm font-medium">Display currencies (rate = units per 1 {baseCurrency})</legend>
        {rows.map((r, i) => (
          <div key={i} className="flex items-end gap-2">
            <div className="grid gap-1">
              <Label htmlFor={`cur-${i}`}>Code</Label>
              <Input id={`cur-${i}`} className="w-24" maxLength={3} value={r.code} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, code: e.target.value } : x)))} />
            </div>
            <div className="grid gap-1">
              <Label htmlFor={`rate-${i}`}>Rate</Label>
              <Input id={`rate-${i}`} className="w-32" type="number" step="any" min="0" value={r.rate} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, rate: e.target.value } : x)))} />
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
              Remove
            </Button>
          </div>
        ))}
        <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => setRows([...rows, { code: "", rate: "1" }])}>
          Add currency
        </Button>
      </fieldset>
      <div className="grid gap-1">
        <Label htmlFor="locales">Extra languages (besides {baseLocale}), comma-separated, e.g. hi, fr</Label>
        <Input id="locales" value={locales} onChange={(e) => setLocales(e.target.value)} />
      </div>
      {msg ? <Alert variant={msg.ok ? "success" : "error"}>{msg.text}</Alert> : null}
      <Button type="submit" className="justify-self-start">
        Save
      </Button>
    </form>
  );
}
