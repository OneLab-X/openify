/**
 * OpenTelemetry bootstrap (loaded with `node --import ./dist/telemetry.js dist/server.js`, before
 * any instrumented module). Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set; then traces of HTTP,
 * Postgres, Redis and outgoing fetch calls go to that OTLP/HTTP collector (Jaeger, Tempo, Honeycomb…).
 */
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { IORedisInstrumentation } from "@opentelemetry/instrumentation-ioredis";
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { NodeSDK } from "@opentelemetry/sdk-node";

export function startTelemetry(serviceName: string): NodeSDK | null {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return null;
  const sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? serviceName,
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [
      // Health and metrics scrapes would drown real traffic.
      new HttpInstrumentation({ ignoreIncomingRequestHook: (req) => /^\/(healthz|readyz|metrics|api\/health|api\/ready)/.test(req.url ?? "") }),
      new PgInstrumentation({ enhancedDatabaseReporting: false }),
      new IORedisInstrumentation(),
      new UndiciInstrumentation(),
    ],
  });
  sdk.start();
  const stop = () => void sdk.shutdown().catch(() => undefined);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  return sdk;
}

startTelemetry("shopkit-worker");
