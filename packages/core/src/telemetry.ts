import { context, propagation, SpanKind, SpanStatusCode, trace, type Attributes } from "@opentelemetry/api";

/**
 * OpenTelemetry helpers (SPEC §2 observability). Only the API package is used here; the api and
 * worker processes register the SDK when OTEL_EXPORTER_OTLP_ENDPOINT is set, otherwise every call
 * is a cheap no-op. Traces cross the outbox: enqueueEvent stores the caller's trace context in
 * the event payload (`_trace`), the worker copies it onto each job and continues the trace.
 */
export const tracer = () => trace.getTracer("shopkit");

/** W3C trace context of the active span (empty without an SDK or active span). */
export function traceCarrier(): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier;
}

export function activeTraceId(): string | undefined {
  return trace.getActiveSpan()?.spanContext().traceId;
}

/** Runs `fn` in a consumer span that continues the trace in `carrier`. */
export async function withJobSpan<T>(name: string, carrier: unknown, attributes: Attributes, fn: () => Promise<T>): Promise<T> {
  const parent = carrier && typeof carrier === "object" ? propagation.extract(context.active(), carrier as Record<string, string>) : context.active();
  return tracer().startActiveSpan(name, { kind: SpanKind.CONSUMER, attributes }, parent, async (span) => {
    try {
      return await fn();
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      span.end();
    }
  });
}
