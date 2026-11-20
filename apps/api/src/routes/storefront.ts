import {
  readDeps,
  translateAll,
  marketsView,
  themeStrings,
  AppError,
  getInstallStore,
  getStorefrontCollection,
  getStorefrontProduct,
  listStorefrontCollections,
  listStorefrontProducts,
  searchStorefront,
  storefrontFacets,
  storeView,
} from "@shopkit/core";
import type { FastifyReply } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { errorResponses, storefrontStore } from "../schemas.js";
import {
  productPageSchema,
  searchResultSchema,
  storefrontCollectionListSchema,
  storefrontCollectionSchema,
  storefrontFacetsSchema,
  storefrontListQuerySchema,
  storefrontProductSchema,
} from "../schemas-catalog.js";

const tags = ["storefront"];
const handleParams = z.object({ handle: z.string().min(1).max(255) });
/** Public catalog reads: short browser/CDN cache; the storefront's own cache is tag-revalidated. */
const CACHE = "public, max-age=30, stale-while-revalidate=300";
const localeQuery = z.object({ locale: z.string().max(10).optional() });

export const storefrontRoutes: FastifyPluginAsyncZod<{ deps: AppDeps }> = async (app, { deps: primary }) => {
  // Catalog reads here never write, so they may use the read replica when one is configured.
  const deps = readDeps(primary);
  async function activeStoreId(): Promise<string> {
    const store = await getInstallStore(deps.db);
    if (!store || store.status !== "active") throw new AppError("setup_required", "This shop is not open yet");
    return store.id;
  }
  const cache = (reply: FastifyReply) => reply.header("cache-control", CACHE);

  app.get(
    "/store",
    { schema: { tags, operationId: "getStorefrontStore", response: { 200: storefrontStore } } },
    async (_req, reply) => {
      const store = await getInstallStore(deps.db);
      cache(reply);
      if (!store || store.status !== "active") return { setupRequired: true, store: null };
      const view = await storeView(deps, store);
      return {
        setupRequired: false,
        store: {
          name: view.name,
          logoUrl: view.logoUrl,
          faviconUrl: view.faviconUrl,
          brand: view.brand,
          currency: view.currency,
          locale: view.locale,
          publicUrl: view.publicUrl,
          email: view.email,
          phone: view.phone,
          country: view.country,
          address: view.address,
        },
      };
    },
  );

  app.get(
    "/products",
    { schema: { tags, operationId: "listStorefrontProducts", querystring: storefrontListQuerySchema, response: { 200: productPageSchema, ...errorResponses } } },
    async (req, reply) => {
      const storeId = await activeStoreId();
      const result = await listStorefrontProducts(deps, storeId, req.query);
      cache(reply);
      return { ...result, items: await translateAll(deps, storeId, req.query.locale, "product", result.items) };
    },
  );

  app.get(
    "/products/:handle",
    { schema: { tags, operationId: "getStorefrontProduct", params: handleParams, querystring: localeQuery, response: { 200: storefrontProductSchema, ...errorResponses } } },
    async (req, reply) => {
      const storeId = await activeStoreId();
      const product = await getStorefrontProduct(deps, storeId, req.params.handle.toLowerCase());
      if (!product) throw new AppError("not_found", "Product not found");
      cache(reply);
      return (await translateAll(deps, storeId, req.query.locale, "product", [product]))[0]!;
    },
  );

  app.get(
    "/collections",
    {
      schema: {
        tags,
        operationId: "listStorefrontCollections",
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), cursor: z.string().max(500).optional() }),
        response: { 200: storefrontCollectionListSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const result = await listStorefrontCollections(deps, await activeStoreId(), req.query);
      cache(reply);
      return result;
    },
  );

  app.get(
    "/collections/:handle",
    { schema: { tags, operationId: "getStorefrontCollection", params: handleParams, querystring: localeQuery, response: { 200: storefrontCollectionSchema, ...errorResponses } } },
    async (req, reply) => {
      const storeId = await activeStoreId();
      const collection = await getStorefrontCollection(deps, storeId, req.params.handle.toLowerCase());
      if (!collection) throw new AppError("not_found", "Collection not found");
      cache(reply);
      return (await translateAll(deps, storeId, req.query.locale, "collection", [collection]))[0]!;
    },
  );

  app.get(
    "/collections/:handle/products",
    {
      schema: {
        tags,
        operationId: "listStorefrontCollectionProducts",
        params: handleParams,
        querystring: storefrontListQuerySchema,
        response: { 200: productPageSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const storeId = await activeStoreId();
      const collection = await getStorefrontCollection(deps, storeId, req.params.handle.toLowerCase());
      if (!collection) throw new AppError("not_found", "Collection not found");
      const result = await listStorefrontProducts(deps, storeId, req.query, { id: collection.id, sortOrder: collection.sortOrder });
      cache(reply);
      return { ...result, items: await translateAll(deps, storeId, req.query.locale, "product", result.items) };
    },
  );

  app.get(
    "/facets",
    {
      schema: {
        tags,
        operationId: "getStorefrontFacets",
        querystring: z.object({ collection: z.string().min(1).max(255).optional() }),
        response: { 200: storefrontFacetsSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const storeId = await activeStoreId();
      let collectionId: string | undefined;
      if (req.query.collection) {
        const c = await getStorefrontCollection(deps, storeId, req.query.collection.toLowerCase());
        if (!c) throw new AppError("not_found", "Collection not found");
        collectionId = c.id;
      }
      const result = await storefrontFacets(deps, storeId, collectionId);
      cache(reply);
      return result;
    },
  );

  app.get(
    "/search",
    {
      config: { rateLimit: { max: 120, timeWindow: "1 minute" } },
      schema: {
        tags,
        operationId: "searchStorefront",
        querystring: z.object({ q: z.string().trim().min(1).max(200), limit: z.coerce.number().int().min(1).max(50).default(24), cursor: z.string().max(200).optional() }),
        response: { 200: searchResultSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const result = await searchStorefront(deps, await activeStoreId(), req.query.q, { limit: req.query.limit, cursor: req.query.cursor });
      cache(reply);
      return result;
    },
  );

  // Markets groundwork: display currencies (manual rates) and storefront locales.
  app.get(
    "/markets",
    {
      schema: {
        tags,
        operationId: "getStorefrontMarkets",
        response: { 200: z.object({ currency: z.string(), currencies: z.array(z.object({ code: z.string(), rate: z.number() })), locale: z.string(), locales: z.array(z.string()) }), ...errorResponses },
      },
    },
    async (_req, reply) => {
      cache(reply);
      return marketsView(deps, await activeStoreId());
    },
  );

  app.get(
    "/translations/:locale/theme",
    { schema: { tags, operationId: "getThemeStrings", params: z.object({ locale: z.string().max(10) }), response: { 200: z.object({ strings: z.record(z.string(), z.string()) }), ...errorResponses } } },
    async (req, reply) => {
      cache(reply);
      return { strings: await themeStrings(deps, await activeStoreId(), req.params.locale) };
    },
  );
};
