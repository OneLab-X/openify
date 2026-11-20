import { beginSetup, launchStore, saveOwnerStep, saveStorageStep, saveStoreStep } from "@shopkit/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Jar, makeHarness, STRONG, type Harness } from "./harness.js";

const replica = { reads: 0 };
let h: Harness;
beforeAll(async () => {
  h = await makeHarness({}, { replica });
  await h.reset();
  await beginSetup(h.deps);
  const actor = { type: "setup" as const };
  await saveOwnerStep(h.deps, actor, { name: "Asha", email: "asha@pls.test", password: STRONG });
  await saveStorageStep(h.deps, actor, { provider: "local", mode: "live" });
  await saveStoreStep(h.deps, actor, { name: "PLS", email: "hello@pls.test", country: "IN", currency: "INR", timezone: "UTC", locale: "en-IN", weightUnit: "kg", publicUrl: "https://shop.test" });
  await launchStore(h.deps, actor);
});
afterAll(() => h.close());

describe("read replica", () => {
  it("serves storefront catalog reads from the replica and admin traffic from the primary", async () => {
    const jar = new Jar();
    const login = jar.absorb(await h.app.inject({ method: "POST", url: "/api/admin/auth/login", payload: { email: "asha@pls.test", password: STRONG } }));
    const headers = { cookie: jar.header, "x-csrf-token": login.json<{ csrf: string }>().csrf };
    replica.reads = 0;
    await h.app.inject({ method: "POST", url: "/api/admin/products", payload: { title: "Kurta", handle: "kurta", status: "active", variants: [{ options: [], price: 100 }] }, headers });
    await h.app.inject({ method: "GET", url: "/api/admin/products", headers });
    expect(replica.reads).toBe(0);
    expect((await h.app.inject({ method: "GET", url: "/api/storefront/products/kurta" })).statusCode).toBe(200);
    expect((await h.app.inject({ method: "GET", url: "/api/storefront/products" })).statusCode).toBe(200);
    expect(replica.reads).toBeGreaterThan(0);
  });
});
