"use client";
import { Alert, Button, Input, Label, Select, Textarea } from "@shopkit/ui";
import { useEffect, useState } from "react";
import { api, errorMessage } from "@/lib/api-client";

type Kind = "product" | "collection" | "page" | "theme";

export function TranslationsEditor({ locales }: { locales: string[] }) {
  const [locale, setLocale] = useState(locales[0] ?? "");
  const [kind, setKind] = useState<Kind>("product");
  const [options, setOptions] = useState<{ id: string; title: string }[]>([]);
  const [resourceId, setResourceId] = useState("");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [translatable, setTranslatable] = useState<string[]>([]);
  const [newKey, setNewKey] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    setResourceId(kind === "theme" ? "strings" : "");
    setOptions([]);
    void (async () => {
      if (kind === "product") setOptions(((await api.GET("/api/admin/products", { params: { query: { limit: 100 } } })).data?.items ?? []).map((p) => ({ id: p.id, title: p.title })));
      if (kind === "collection") setOptions(((await api.GET("/api/admin/collections", { params: { query: {} } })).data ?? []).map((c) => ({ id: c.id, title: c.title })));
      if (kind === "page") setOptions(((await api.GET("/api/admin/pages", { params: { query: {} } })).data?.items ?? []).map((p) => ({ id: p.id, title: p.title })));
    })();
  }, [kind]);

  useEffect(() => {
    if (!locale || !resourceId) return;
    void api.GET("/api/admin/translations/{locale}/{resourceType}/{resourceId}", { params: { path: { locale, resourceType: kind, resourceId } } }).then(({ data }) => {
      setFields(data?.fields ?? {});
      setTranslatable(data?.translatable ?? []);
    });
  }, [locale, kind, resourceId]);

  if (locales.length === 0) return <p className="text-sm text-muted-foreground">Add an extra language above first.</p>;
  const keys = kind === "theme" ? Object.keys(fields) : translatable;

  async function save() {
    const { data, error } = await api.PUT("/api/admin/translations/{locale}/{resourceType}/{resourceId}", { params: { path: { locale, resourceType: kind, resourceId } }, body: { fields } });
    if (!data) return setMsg({ ok: false, text: errorMessage(error) });
    setFields(data.fields);
    setMsg({ ok: true, text: "Translations saved." });
  }

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap gap-3">
        <div className="grid gap-1">
          <Label htmlFor="t-locale">Language</Label>
          <Select id="t-locale" value={locale} onChange={(e) => setLocale(e.target.value)}>
            {locales.map((l) => (
              <option key={l}>{l}</option>
            ))}
          </Select>
        </div>
        <div className="grid gap-1">
          <Label htmlFor="t-kind">What</Label>
          <Select id="t-kind" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            <option value="product">Product</option>
            <option value="collection">Collection</option>
            <option value="page">Page</option>
            <option value="theme">Theme strings</option>
          </Select>
        </div>
        {kind !== "theme" ? (
          <div className="grid gap-1">
            <Label htmlFor="t-res">Item</Label>
            <Select id="t-res" value={resourceId} onChange={(e) => setResourceId(e.target.value)}>
              <option value="">Choose…</option>
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.title}
                </option>
              ))}
            </Select>
          </div>
        ) : null}
      </div>
      {resourceId
        ? keys.map((k) => (
            <div key={k} className="grid gap-1">
              <Label htmlFor={`f-${k}`}>{k}</Label>
              {k.endsWith("Html") ? (
                <Textarea id={`f-${k}`} rows={5} value={fields[k] ?? ""} onChange={(e) => setFields({ ...fields, [k]: e.target.value })} />
              ) : (
                <Input id={`f-${k}`} value={fields[k] ?? ""} onChange={(e) => setFields({ ...fields, [k]: e.target.value })} />
              )}
            </div>
          ))
        : null}
      {kind === "theme" ? (
        <div className="flex items-end gap-2">
          <div className="grid gap-1">
            <Label htmlFor="t-new">Add string key</Label>
            <Input id="t-new" placeholder="header.search" value={newKey} onChange={(e) => setNewKey(e.target.value)} />
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => newKey && (setFields({ ...fields, [newKey]: fields[newKey] ?? "" }), setNewKey(""))}>
            Add
          </Button>
        </div>
      ) : null}
      {msg ? <Alert variant={msg.ok ? "success" : "error"}>{msg.text}</Alert> : null}
      {resourceId ? (
        <Button className="justify-self-start" onClick={() => void save()}>
          Save translations
        </Button>
      ) : null}
    </div>
  );
}
