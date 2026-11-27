/**
 * k6 load test (Phase 6 scaling check): storefront product page and the checkout flow.
 *
 *   k6 run -e BASE_URL=https://localhost:8443 e2e/load/storefront.js
 *
 * Needs a launched shop with at least one active product in stock and a payment method (the e2e
 * suite leaves one behind). The stack must allow the load generator's request rate:
 * set RATE_LIMIT_PER_IP=100000 for the api (docker-compose.e2e.yml does). Targets are the
 * thresholds below and are documented in docs/SCALING.md.
 */
/* global __ENV, __VU, __ITER */
import http from "k6/http";
import { check, group, sleep } from "k6";
import { Rate, Trend } from "k6/metrics";

const BASE = (__ENV.BASE_URL || "https://localhost:8443").replace(/\/$/, "");
const API = { headers: { "content-type": "application/json", "x-shopkit-client": "storefront" } };
const checkoutStep = new Trend("checkout_step_duration", true);
const failures = new Rate("flow_failures");

export const options = {
  insecureSkipTLSVerify: true,
  scenarios: {
    product_page: { executor: "ramping-vus", exec: "productPage", startVUs: 0, stages: [{ duration: "20s", target: 50 }, { duration: "60s", target: 50 }, { duration: "10s", target: 0 }] },
    checkout: { executor: "constant-vus", exec: "checkout", vus: 20, duration: "80s", startTime: "10s" },
  },
  thresholds: {
    "http_req_failed": ["rate<0.01"],
    "http_req_duration{scenario:product_page}": ["p(95)<500", "p(99)<1200"],
    "checkout_step_duration": ["p(95)<800"],
    "flow_failures": ["rate<0.01"],
    "http_reqs{scenario:product_page}": ["rate>40"],
  },
};

export function setup() {
  const res = http.get(`${BASE}/api/storefront/products?limit=24&available=true`, { headers: { accept: "application/json" } });
  const items = res.json("items") || [];
  if (!items.length) throw new Error("No available products: run the e2e suite (or create a product) first");
  return { handles: items.map((p) => p.handle) };
}

export function productPage(data) {
  const handle = data.handles[Math.floor(Math.random() * data.handles.length)];
  const res = http.get(`${BASE}/products/${handle}`, { tags: { page: "product" } });
  failures.add(!check(res, { "product page 200": (r) => r.status === 200, "has title": (r) => r.body.includes("<h1") }));
  sleep(0.5);
}

export function checkout(data) {
  const handle = data.handles[Math.floor(Math.random() * data.handles.length)];
  group("checkout", () => {
    const product = http.get(`${BASE}/api/storefront/products/${handle}`);
    const variant = (product.json("variants") || []).find((v) => v.available) || (product.json("variants") || [])[0];
    if (!variant) return failures.add(true);
    const steps = [
      ["add to cart", () => http.post(`${BASE}/api/storefront/cart/lines`, JSON.stringify({ lines: [{ variantId: variant.id, quantity: 1 }] }), API)],
      ["start checkout", () => http.post(`${BASE}/api/storefront/checkout`, null, API)],
    ];
    let checkoutId = null;
    for (const [name, call] of steps) {
      const r = call();
      checkoutStep.add(r.timings.duration, { step: name });
      if (!check(r, { [`${name} ok`]: (x) => x.status === 200 })) return failures.add(true);
      if (name === "start checkout") checkoutId = r.json("checkoutId");
    }
    const address = { firstName: "Load", lastName: "Test", line1: "1 MG Road", city: "Bengaluru", province: "Karnataka", postalCode: "560001", country: "IN", phone: "+91 98765 43210" };
    const update = http.patch(`${BASE}/api/storefront/checkouts/${checkoutId}`, JSON.stringify({ email: `load+${__VU}-${__ITER}@example.com`, shippingAddress: address }), API);
    checkoutStep.add(update.timings.duration, { step: "address and totals" });
    failures.add(!check(update, { "checkout totals": (x) => x.status === 200 && typeof x.json("total") === "number" }));
  });
  sleep(1);
}
