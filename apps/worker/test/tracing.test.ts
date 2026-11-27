import { randomBytes } from "node:crypto";
import { context, trace } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { beginSetup, enqueueEvent } from "@shopkit/core";
import { resetDatabase } from "@shopkit/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { loadWorkerConfig } from "../src/config.js";
import { createRuntime, type WorkerRuntime } from "../src/runtime.js";

const silent = { info() {}, warn() {}, error() {} };
/** Collects ended spans in memory (structurally a SpanProcessor). */
interface EndedSpan {
  name: string;
  spanContext(): { traceId: string };
}
const ended: EndedSpan[] = [];
const collector = { onStart() {}, onEnd: (s: EndedSpan) => void ended.push(s), forceFlush: () => Promise.resolve(), shutdown: () => Promise.resolve() };
const sdk = new NodeSDK({ serviceName: "test", spanProcessors: [collector], instrumentations: [] });
let rt: WorkerRuntime;

beforeAll(async () => {
  sdk.start();
  const env = {
    DATABASE_URL: inject("databaseUrl"),
    REDIS_URL: inject("redisUrl"),
    PUBLIC_URL: "https://shop.test",
    SESSION_SECRET: "s".repeat(32),
    SHOPKIT_MASTER_KEY: randomBytes(32).toString("base64"),
    SHOPKIT_DATA_DIR: "/tmp/shopkit-worker-test",
  };
  rt = createRuntime(loadWorkerConfig(env), silent, env);
  await resetDatabase(rt.deps);
  await rt.deps.redis.flushdb();
});
afterAll(async () => {
  await rt.close();
  await sdk.shutdown();
});

describe("tracing", () => {
  it("continues an API request's trace in the worker job that its outbox event produced", async () => {
    const storeId = await beginSetup(rt.deps);
    const span = trace.getTracer("test").startSpan("POST /api/admin/products");
    await context.with(trace.setSpan(context.active(), span), () =>
      enqueueEvent(rt.deps.db, { storeId, type: "collection.updated", payload: { collectionId: "c1", handle: "summer" } }),
    );
    span.end();
    const traceId = span.spanContext().traceId;

    await rt.dispatchOnce();
    const deadline = Date.now() + 10_000;
    let consumer: EndedSpan | undefined;
    while (!consumer && Date.now() < deadline) {
      consumer = ended.find((s) => s.name === "revalidate tags");
      if (!consumer) await new Promise((r) => setTimeout(r, 100));
    }
    expect(consumer).toBeTruthy();
    expect(consumer!.spanContext().traceId).toBe(traceId);
  });
});
