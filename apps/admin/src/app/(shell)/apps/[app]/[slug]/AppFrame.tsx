"use client";
import { Alert } from "@shopkit/ui";
import { useEffect, useState } from "react";
import { api, errorMessage } from "@/lib/api-client";

export function AppFrame({ app, slug }: { app: string; slug: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.POST("/api/admin/apps/{key}/pages/{slug}/session", { params: { path: { key: app, slug } } }).then(({ data, error: err }) => {
      if (!data) return setError(errorMessage(err));
      setSrc(data.src);
      setTitle(data.title);
    });
  }, [app, slug]);
  if (error) return <Alert variant="error">{error}</Alert>;
  if (!src) return <p className="text-sm text-muted-foreground">Loading app…</p>;
  return (
    <div className="grid gap-3">
      <h1 className="text-2xl font-semibold">{title}</h1>
      <iframe title={title} src={src} className="h-[75vh] w-full rounded-md border" sandbox="allow-scripts allow-forms allow-same-origin allow-popups" />
    </div>
  );
}
