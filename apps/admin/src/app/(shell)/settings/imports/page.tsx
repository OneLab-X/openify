import { serverApi } from "@/lib/api-server";
import { ImportsPanel } from "./ImportsPanel";

export default async function ImportsPage() {
  const api = await serverApi();
  const [shopify, woo] = await Promise.all([
    api.GET("/api/admin/jobs", { params: { query: { type: "shopify_import" } } }),
    api.GET("/api/admin/jobs", { params: { query: { type: "woocommerce_import" } } }),
  ]);
  const jobs = [...(shopify.data ?? []), ...(woo.data ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return <ImportsPanel initial={jobs} />;
}
