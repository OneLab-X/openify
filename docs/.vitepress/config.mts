import { defineConfig } from "vitepress";

// Docs site (Phase 6 item 9): built from docs/*.md, published to GitHub Pages by .github/workflows/docs.yml.
export default defineConfig({
  title: "Shopkit",
  description: "Self-hosted, open-source alternative to Shopify",
  base: process.env.DOCS_BASE ?? "/openify/",
  srcExclude: ["prompts/**", "PLS-REFERENCE.md", "node_modules/**"],
  cleanUrls: true,
  // Links into the source tree (../apps, ../scripts…) point at GitHub, not at docs pages.
  ignoreDeadLinks: [/^\.\.\//, /^\/?(apps|packages|scripts|deploy|examples|docker)\//, /localhost/],
  themeConfig: {
    nav: [
      { text: "Install", link: "/INSTALLATION" },
      { text: "API", link: "/API" },
      { text: "Apps", link: "/APPS" },
      { text: "Changelog", link: "https://github.com/OneLab-X/openify/blob/main/CHANGELOG.md" },
    ],
    sidebar: [
      { text: "Run a shop", items: [
        { text: "Installation", link: "/INSTALLATION" },
        { text: "Providers", link: "/PROVIDERS" },
        { text: "Themes & markets", link: "/THEMING" },
        { text: "Importing (Shopify, WooCommerce, PLS)", link: "/IMPORTING" },
        { text: "Backups & restore", link: "/BACKUPS" },
        { text: "Upgrading", link: "/UPGRADING" },
      ] },
      { text: "Operate at scale", items: [
        { text: "Observability", link: "/OBSERVABILITY" },
        { text: "Scaling & load test", link: "/SCALING" },
        { text: "Kubernetes (Helm)", link: "/KUBERNETES" },
      ] },
      { text: "Build on Shopkit", items: [
        { text: "Admin API & webhooks", link: "/API" },
        { text: "Apps", link: "/APPS" },
        { text: "Contributing", link: "/CONTRIBUTING" },
        { text: "Development", link: "/DEVELOPMENT" },
        { text: "Releasing", link: "/RELEASING" },
        { text: "Specification", link: "/SPEC" },
        { text: "Decisions", link: "/DECISIONS" },
      ] },
    ],
    search: { provider: "local" },
    socialLinks: [{ icon: "github", link: "https://github.com/OneLab-X/openify" }],
  },
});
