import { describe, expect, it } from "vitest";
import { appManifestSchema, signSessionToken, verifySessionToken } from "../src/index.js";

describe("app sdk", () => {
  it("signs and verifies session tokens with audience and expiry", () => {
    const t = signSessionToken("s3cret", { iss: "https://shop.test", aud: "demo-pay", sub: "staff", store: "store", perms: ["orders:read"] }, 60, 1_000_000);
    expect(verifySessionToken(t, "s3cret", { audience: "demo-pay", nowMs: 1_000_000 })?.sub).toBe("staff");
    expect(verifySessionToken(t, "other", { nowMs: 1_000_000 })).toBeNull();
    expect(verifySessionToken(t, "s3cret", { audience: "nope", nowMs: 1_000_000 })).toBeNull();
    expect(verifySessionToken(t, "s3cret", { nowMs: 1_000_000 + 61_000 })).toBeNull();
    const [h, , s] = t.split(".");
    const forged = `${h}.${Buffer.from(JSON.stringify({ aud: "demo-pay", exp: 9e9 })).toString("base64url")}.${s}`;
    expect(verifySessionToken(forged, "s3cret")).toBeNull();
  });

  it("validates manifests", () => {
    expect(appManifestSchema.safeParse({ id: "Bad Id", name: "x", version: "1" }).success).toBe(false);
    expect(appManifestSchema.parse({ id: "demo-pay", name: "Demo", version: "1.0.0", permissions: ["provides:payment"] }).permissions).toEqual(["provides:payment"]);
  });
});
