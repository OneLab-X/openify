// @ts-check
/**
 * Demo Pay: an example third-party Shopkit app, written the way an npm package would be. It needs
 * no dependencies: zod, error classes and HMAC helpers come from the `sdk` argument.
 *
 * - payment provider "demo-pay" (redirect flow, test mode only): sends the shopper to this app's
 *   /pay page, which returns to the checkout with an HMAC-signed result that verifyReturn checks;
 * - admin page "Recent orders", rendered from the Admin API with the app's own scoped key;
 * - storefront section "Demo Pay badge";
 * - an orders/paid webhook handler.
 *
 * @param {import("@shopkit/app-sdk").AppSdk} sdk
 * @returns {import("@shopkit/app-sdk").AppDefinition}
 */
export default function demoPay(sdk) {
  const { z, hmacHex, safeEqual, WebhookSignatureError, ProviderError } = sdk;
  const esc = (/** @type {unknown} */ v) =>
    String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const sign = (/** @type {string} */ key, /** @type {Record<string, string>} */ p) =>
    hmacHex(key, `${p.order}|${p.amount}|${p.currency}|${p.status}`);
  /** @type {string[]} */
  const paidOrders = [];

  return {
    providers: [
      {
        id: "demo-pay",
        kind: "payment",
        displayName: "Demo Pay (app)",
        description: "Test-only redirect payments from the Demo Pay app.",
        modes: ["test"],
        paymentFlow: "redirect",
        configSchema: z.object({
          label: z.string().max(60).default("Demo Pay").meta({ title: "Label shown on the pay page" }),
        }),
        secretsSchema: z.object({
          signingKey: z
            .string()
            .min(16)
            .meta({ title: "Signing key", description: "Any random string of 16+ characters" }),
        }),
        last4Field: "signingKey",
        create(ctx) {
          const { signingKey } = /** @type {{ signingKey: string }} */ (ctx.secrets);
          const { label } = /** @type {{ label: string }} */ (ctx.config);
          return {
            async testCredentials() {
              return { ok: true, message: "Demo Pay needs no remote account" };
            },
            async createSession({ order, amount, currency, returnUrl }) {
              const p = { order: order.id, amount: String(amount), currency, status: "paid" };
              const q = new URLSearchParams({ ...p, label, return: returnUrl, sig: sign(signingKey, p) });
              return {
                providerOrderId: `dp_${order.id}`,
                clientPayload: {},
                redirectUrl: `${ctx.runtime.publicUrl}/api/apps/demo-pay/r/pay?${q}`,
              };
            },
            async verifyReturn(payload) {
              const p = {
                order: String(payload.order ?? ""),
                amount: String(payload.amount ?? ""),
                currency: String(payload.currency ?? ""),
                status: String(payload.status ?? ""),
              };
              if (typeof payload.sig !== "string" || !safeEqual(payload.sig, sign(signingKey, p)))
                throw new WebhookSignatureError("Demo Pay signature mismatch");
              return {
                status: p.status === "paid" ? "captured" : "failed",
                providerPaymentId: `dpp_${p.order}`,
                providerOrderId: `dp_${p.order}`,
                amount: Number(p.amount),
                amountRefunded: 0,
                currency: p.currency,
                method: "demo",
                orderReference: p.order,
              };
            },
            async parseWebhook() {
              throw new WebhookSignatureError("Demo Pay sends no webhooks");
            },
            async refund(paymentId, amount, _reason, key) {
              return {
                id: `dpr_${key ?? paymentId}`,
                kind: "refund",
                status: "success",
                amount,
                currency: "",
              };
            },
            async getPayment() {
              throw new ProviderError("Demo Pay keeps no payment records");
            },
          };
        },
      },
    ],

    routes: [
      {
        method: "GET",
        path: "/pay",
        public: true,
        handler(req) {
          const q = req.query;
          const back = (/** @type {Record<string, string>} */ extra) =>
            `${q.return}${String(q.return).includes("?") ? "&" : "?"}${new URLSearchParams(extra)}`;
          const paid = back({
            order: q.order,
            amount: q.amount,
            currency: q.currency,
            status: "paid",
            sig: q.sig,
          });
          const amount = (Number(q.amount) / 100).toFixed(2);
          return {
            body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(q.label)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:48px auto;padding:0 16px}a{display:block;margin:12px 0;padding:12px;border-radius:8px;text-align:center;text-decoration:none}.pay{background:#111827;color:#fff}.cancel{border:1px solid #d1d5db;color:#111827}</style></head>
<body><h1>${esc(q.label)}</h1><p>Test payment of <strong>${esc(q.currency)} ${esc(amount)}</strong>. No money moves.</p>
<a class="pay" href="${esc(paid)}">Pay now</a><a class="cancel" href="${esc(back({ cancelled: "1" }))}">Cancel</a></body></html>`,
          };
        },
      },
    ],

    adminPages: [
      {
        slug: "orders",
        title: "Demo Pay",
        async render(ctx) {
          const res =
            /** @type {{ status: number; data: { items?: { name: string; financialStatus: string }[] } }} */ (
              await ctx.admin.request("GET", "/orders?limit=5")
            );
          const rows = (res.data.items ?? [])
            .map((o) => `<li>${esc(o.name)} · ${esc(o.financialStatus)}</li>`)
            .join("");
          return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Demo Pay</title><style>body{font-family:system-ui,sans-serif;padding:16px}</style></head>
<body><h1>Demo Pay</h1><p>Signed in as staff ${esc(ctx.session.sub.slice(0, 8))}. Orders paid through the webhook handler this process: ${paidOrders.length}.</p>
<h2>Recent orders</h2><ul data-testid="demo-pay-orders">${rows || "<li>No orders yet</li>"}</ul></body></html>`;
        },
      },
    ],

    storefrontSections: [
      {
        type: "badge",
        name: "Demo Pay badge",
        render(settings) {
          return `<p class="demo-pay-badge">${esc(settings.text ?? "Pay securely with Demo Pay")}</p>`;
        },
      },
    ],

    webhooks: {
      "orders/paid": async (payload, ctx) => {
        const order = /** @type {{ id?: string; name?: string } | null} */ (payload.order);
        if (order?.id) paidOrders.push(order.id);
        ctx.log.info({ order: order?.name }, "demo-pay saw a paid order");
      },
    },
  };
}
