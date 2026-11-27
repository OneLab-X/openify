# Providers

Every integration is an adapter registered in the provider registry (SPEC §7). Merchants pick and configure
providers in **Admin → Settings**; secrets are encrypted at rest and never returned by the API.

| Kind | Built in |
|---|---|
| Payments | Razorpay, Stripe, PayPal, Cashfree, PhonePe, Cash on Delivery, manual bank transfer |
| Storage | Local disk, MinIO/S3-compatible, AWS S3, Cloudflare R2, Google Cloud Storage, Azure Blob, Backblaze B2, Google Drive |
| Email | SMTP, Resend, Amazon SES, Postmark |
| Analytics | GA4, Plausible, Umami, Matomo, PostHog, Meta Pixel |
| Shipping | Manual, Shiprocket, Delhivery, EasyPost |

Each payment provider shows the webhook URL to paste in its dashboard
(`https://<domain>/api/webhooks/payments/<provider>`); webhooks are the source of truth for payment state.

## More providers from apps

An [app](./APPS.md) can register providers of any kind it was approved for (`provides:payment`, …). They appear
in the same settings pages as built-in providers, with forms generated from the provider's zod schemas.
