# Themes & markets

## Themes

A theme is a package of React section components plus JSON templates (`packages/theme-sdk`, default theme in
`packages/themes/default`). Merchants edit sections, blocks and settings in **Online store → Theme editor** with
live preview, then publish or roll back versions. Brand colours and logo from setup are global theme settings.

The **App section** section renders a section offered by an installed app (`app-id/section-type`, e.g.
`demo-pay/badge`); its HTML is sanitised server-side.

## Markets (groundwork)

**Settings → Markets & languages**:

- **Display currencies** with your own exchange rates (units per 1 store currency). Shoppers pick a currency in
  the header; catalog prices are converted for display. Cart, checkout, orders and payments always use the store
  currency — the checkout says so.
- **Languages**: add locales (e.g. `hi`, `fr`), then translate product, collection and page text and theme
  strings (keys such as `header.search`) in the translations editor. Shoppers pick a language in the header;
  untranslated text falls back to the default.

Not yet: per-market prices, locale-prefixed URLs (`/fr/...`), hreflang, automatic rate feeds.
