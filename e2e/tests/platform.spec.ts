import { expect, test, type Page } from "@playwright/test";
import { psql } from "../fixtures/stack.js";

/**
 * Phase 6 in the browser against the compose stack (e2e overlay: the demo-pay app is mounted from
 * examples/apps and the payment sandbox doubles as a webhook receiver that can be taken down).
 */
test.describe.configure({ mode: "serial" });

const OWNER = { email: "asha@shopkit.test", password: "violet-Trombone-47-sunrise" };
const SANDBOX = `http://127.0.0.1:${process.env.SANDBOX_HOST_PORT ?? "14200"}`;
/** The receiver as the worker container reaches it. */
const RECEIVER = "http://payments-sandbox:4200/hooks";
const HANDLE = "e2e-platform-print";
const sql = (q: string) => psql(q).trim();
let apiKey = "";

/** Collects Content-Security-Policy violations reported in the console. */
function cspWatch(page: Page) {
  const violations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Content-Security-Policy/i.test(m.text())) violations.push(m.text());
  });
  return violations;
}

async function signIn(page: Page) {
  await page.goto("/admin/login");
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByRole("textbox", { name: "Password", exact: true }).fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: /^Welcome, / })).toBeVisible();
}

test("creates a scoped API key in the admin and uses it on /api/admin/v1", async ({ page, request }) => {
  const csp = cspWatch(page);
  await signIn(page);
  await page.goto("/admin/settings/api");
  await page.getByLabel("Key name").fill("E2E integration");
  for (const scope of ["products:read", "products:write", "settings:payments", "orders:read"]) {
    await page.getByRole("checkbox", { name: scope, exact: true }).first().check();
  }
  await page.getByRole("button", { name: "Create key" }).click();
  apiKey = (await page.getByTestId("new-api-key").textContent())!.trim();
  expect(apiKey).toMatch(/^shpk_/);

  const auth = { authorization: `Bearer ${apiKey}` };
  const created = await request.post("/api/admin/v1/products", {
    headers: auth,
    data: { title: "E2E Platform Print", handle: HANDLE, status: "active", variants: [{ options: [], price: 49_900, inventory: [{ available: 50 }] }] },
  });
  expect(created.status(), await created.text()).toBe(200);
  expect((await request.get("/api/admin/v1/customers", { headers: auth })).status()).toBe(403);
  expect((await request.get("/api/admin/products", { headers: auth })).status()).toBe(401);
  const docs = await request.get("/api/openapi.json");
  expect(Object.keys(((await docs.json()) as { paths: Record<string, unknown> }).paths)).toContain("/api/admin/v1/products");
  expect(csp).toEqual([]);
});

test("webhook deliveries survive a receiver outage, then replay with the same event id", async ({ page, request }) => {
  await signIn(page);
  await page.goto("/admin/settings/api");
  await page.getByLabel("Endpoint URL").fill(RECEIVER);
  await page.getByRole("checkbox", { name: "products/update", exact: true }).check();
  await page.getByRole("button", { name: "Add webhook" }).click();
  await expect(page.getByTestId("webhook-secret")).toContainText("whsec_");

  // Receiver goes down; a product update is delivered later by a retry.
  await request.post(`${SANDBOX}/hooks/state`, { data: { up: false } });
  const auth = { authorization: `Bearer ${apiKey}` };
  const id = sql(`select id from products where handle = '${HANDLE}'`);
  const before = (await (await request.get(`${SANDBOX}/hooks/received`)).json()) as unknown[];
  await request.put(`/api/admin/v1/products/${id}`, { headers: auth, data: { title: "E2E Platform Print v2", handle: HANDLE, status: "active", variants: [{ options: [], price: 49_900 }] } });
  await expect(async () => {
    expect(Number(sql(`select coalesce(max(attempts), 0) from webhook_deliveries where topic = 'products/update' and status = 'pending'`))).toBeGreaterThanOrEqual(1);
  }).toPass({ timeout: 30_000 });
  await request.post(`${SANDBOX}/hooks/state`, { data: { up: true } });

  type Hook = { topic: string; eventId: string; replay: boolean; body: string };
  let delivered: Hook | undefined;
  await expect(async () => {
    const all = (await (await request.get(`${SANDBOX}/hooks/received`)).json()) as Hook[];
    delivered = all.slice(before.length).find((h) => h.topic === "products/update" && !h.replay);
    expect(delivered).toBeTruthy();
  }).toPass({ timeout: 60_000 });
  expect(JSON.parse(delivered!.body)).toMatchObject({ topic: "products/update", product: { handle: HANDLE, title: "E2E Platform Print v2" } });

  // Manual replay from the delivery log resends the same event.
  await page.reload();
  await page.getByRole("button", { name: "Refresh" }).first().click();
  await page.getByRole("row", { name: /products\/update/ }).first().getByRole("button", { name: "Replay" }).click();
  await expect(page.getByText("Delivery queued again.")).toBeVisible();
  await expect(async () => {
    const all = (await (await request.get(`${SANDBOX}/hooks/received`)).json()) as Hook[];
    expect(all.some((h) => h.replay && h.eventId === delivered!.eventId)).toBe(true);
  }).toPass({ timeout: 30_000 });
});

test("installs the demo-pay app: its payment method checks out and its admin page opens", async ({ page, context, request }) => {
  const csp = cspWatch(page);
  await signIn(page);
  await page.goto("/admin/settings/apps");
  await expect(page.getByText("Demo Pay", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Install" }).first().click();
  await expect(page.getByRole("dialog", { name: "Permissions for Demo Pay" })).toContainText("Add a payment method");
  await page.getByRole("button", { name: "Approve and install" }).click();
  await expect(page.getByText(/App installed/)).toBeVisible();

  // Configure the app's provider like any built-in one (here through the API key).
  const cred = await request.put("/api/admin/v1/credentials/payment/demo-pay/test", { headers: { authorization: `Bearer ${apiKey}` }, data: { config: {}, secrets: { signingKey: "e2e-demo-pay-signing-key" } } });
  expect(cred.status(), await cred.text()).toBe(200);

  // Shopper pays with Demo Pay.
  const shopper = await context.browser()!.newContext({ ignoreHTTPSErrors: true });
  const sp = await shopper.newPage();
  const shopperCsp = cspWatch(sp);
  await expect(async () => {
    await sp.goto(`/products/${HANDLE}`);
    await expect(sp.getByRole("button", { name: "Add to cart" })).toBeEnabled({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  expect((await sp.request.get(`/products/${HANDLE}`)).headers()["content-security-policy"]).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
  await sp.getByRole("button", { name: "Add to cart" }).click();
  await sp.getByTestId("cart-link").click();
  await sp.getByRole("button", { name: "Check out" }).click();
  await sp.getByLabel("Email", { exact: true }).fill("demo.pay@example.com");
  await sp.getByLabel("First name").fill("Ravi");
  await sp.getByLabel("Last name").fill("K");
  await sp.getByLabel("Address", { exact: true }).fill("2 Church Street");
  await sp.getByLabel("City").fill("Bengaluru");
  await sp.getByLabel("State / province").fill("Karnataka");
  await sp.getByLabel("Postal code").fill("560001");
  await sp.getByLabel("Postal code").blur();
  await sp.getByRole("radio", { name: "Demo Pay (app)" }).check();
  await sp.getByRole("button", { name: /^Pay now|^Continue to payment|^Place order/ }).click();
  await expect(sp).toHaveURL(/\/api\/apps\/demo-pay\/r\/pay/);
  await sp.getByRole("link", { name: "Pay now" }).click();
  await expect(sp.getByRole("heading", { name: "Thank you for your order!" })).toBeVisible({ timeout: 30_000 });
  await expect(sp.getByTestId("financial-status")).toHaveText("Paid");
  expect(shopperCsp).toEqual([]);
  await shopper.close();
  expect(sql(`select payment_provider from orders where email = 'demo.pay@example.com' order by placed_at desc limit 1`)).toBe("demo-pay");

  // The app's admin page, in an iframe with a signed session token, lists that order.
  await page.goto("/admin");
  await page.getByRole("link", { name: "Demo Pay" }).click();
  const frame = page.frameLocator('iframe[title="Demo Pay"]');
  await expect(frame.getByTestId("demo-pay-orders")).toContainText("paid");
  expect(csp).toEqual([]);
});

test("takes a backup from Settings → Backups", async ({ page }) => {
  await signIn(page);
  await page.goto("/admin/settings/backups");
  await page.getByRole("button", { name: "Back up now" }).click();
  await expect(page.getByText("Backup started.")).toBeVisible();
  await expect(async () => {
    expect(sql(`select status from backups order by created_at desc limit 1`)).toBe("completed");
  }).toPass({ timeout: 90_000 });
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("link", { name: "db.dump" }).first()).toBeVisible();
});
