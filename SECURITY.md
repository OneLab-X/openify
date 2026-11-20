# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

- Use GitHub's private vulnerability reporting: **Security → Report a vulnerability** on this repository, or
- email the maintainers at the address listed in the repository profile with the subject `SECURITY: <short summary>`.

Include what you found, the affected version (image tag or commit), steps to reproduce and the impact you expect. We
will acknowledge the report within **3 working days**, give a first assessment within **10 working days**, and keep
you updated until it is fixed. We aim to release a fix for critical and high issues within **30 days**, coordinate
the disclosure date with you, and credit you in the release notes unless you prefer otherwise. We do not take legal
action against good-faith research that respects this policy (no data destruction, no access to other people's
shops, no denial of service, stop and report as soon as you have a proof of concept).

## Supported versions

Security fixes go into the latest minor release. Self-hosters should follow [docs/UPGRADING.md](docs/UPGRADING.md)
and keep `SHOPKIT_VERSION` current.

## How Shopkit protects a shop

| Area | Measure |
|---|---|
| Provider secrets | Envelope encryption (AES-256-GCM, per-secret data key wrapped by `SHOPKIT_MASTER_KEY`), write-only through the API, never logged (pino redaction). Webhook signing secrets, app secrets and app API keys use the same scheme. `pnpm shopkit keys:rotate` re-wraps all of them. |
| Staff auth | argon2id passwords, Redis sessions in httpOnly SameSite=Lax cookies, 8-hour idle timeout, TOTP 2FA (enforceable), lockout after 5 failures, RBAC permission strings. |
| CSRF | Cookie-authenticated admin writes need the `X-CSRF-Token` header matching the session; storefront writes need the `X-Shopkit-Client` header (a cross-site form cannot set it). API keys are bearer tokens and never ride on cookies. |
| API keys | `shpk_…` keys shown once and stored as SHA-256 hashes; scoped to permission strings (never more than their creator holds, shrinking if the creator is demoted); optional expiry; last use recorded; accepted only on `/api/admin/v1`. |
| Rate limits | Per IP for browsers and the storefront, per key for Admin API keys (configurable per key), plus login throttling. |
| Content-Security-Policy | Storefront and admin send a per-request nonce CSP with `'strict-dynamic'`; app pages and app routes get a restrictive CSP and may not set cookies or loosen framing. |
| Outgoing requests | Webhook URLs, CSV/Shopify image imports and app callbacks are checked against private and loopback addresses (SSRF) on every request, and redirects are not followed blindly. |
| Webhooks | Inbound: signature verified on the raw body, deduplicated by provider event id. Outbound: HMAC-SHA256 `X-Shopkit-Signature: t=…,v1=…` per subscription secret. |
| Uploads | Content-type sniffing, size limits, images re-encoded with sharp. Rich text is sanitised with DOMPurify on output; app storefront sections are sanitised the same way. |
| Supply chain | `pnpm audit --prod --audit-level high` and a Trivy scan of every container image run in CI; images are built in CI and published to GHCR with provenance. |
| Backups | Database dumps and media manifests go to the merchant's storage provider; the master key is deliberately **not** in a backup. |

## Apps run inside Shopkit

An installed app is an npm package whose code runs **in the api and worker processes**. Its manifest permissions
(Admin API scopes and `provides:*` capabilities, approved by the owner at install) limit what it can do through
Shopkit — its API key, provider kinds, admin pages, storefront sections and webhook topics — but they are **not a
sandbox**: a malicious package could read the process environment. Install only apps you trust and have reviewed,
the same way you would treat any npm dependency.

## Operator checklist

- Keep `.env` (it holds `SHOPKIT_MASTER_KEY`) out of version control and back it up separately from data backups.
- Serve only over HTTPS (Caddy does this automatically for a public domain).
- Keep `/metrics` internal (Caddy does not route it) or set `METRICS_TOKEN`.
- Leave `OUTBOUND_ALLOW_PRIVATE_URLS` unset in production; it exists for test stacks only.
- Enforce two-factor authentication for staff in **Settings → Staff & security**.
