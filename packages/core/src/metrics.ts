/**
 * Minimal Prometheus metrics (text exposition format 0.0.4), hand-rolled to avoid a dependency.
 * One registry per process; apps add scrape-time collectors (queue depth, outbox lag).
 */
type Labels = Record<string, string | number>;

const escape = (v: string) => v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
const labelKey = (labels: Labels) =>
  Object.keys(labels)
    .sort()
    .map((k) => `${k}="${escape(String(labels[k]))}"`)
    .join(",");
const fmt = (name: string, key: string, value: number) => `${name}${key ? `{${key}}` : ""} ${Number.isFinite(value) ? value : 0}`;

abstract class Metric {
  constructor(
    readonly name: string,
    readonly help: string,
    readonly type: "counter" | "gauge" | "histogram",
  ) {}
  abstract lines(): string[];
}

export class Counter extends Metric {
  #values = new Map<string, number>();
  constructor(name: string, help: string) {
    super(name, help, "counter");
  }
  inc(labels: Labels = {}, by = 1) {
    const k = labelKey(labels);
    this.#values.set(k, (this.#values.get(k) ?? 0) + by);
  }
  lines() {
    return [...this.#values].map(([k, v]) => fmt(this.name, k, v));
  }
}

export class Gauge extends Metric {
  #values = new Map<string, number>();
  constructor(name: string, help: string) {
    super(name, help, "gauge");
  }
  set(labels: Labels, value: number) {
    this.#values.set(labelKey(labels), value);
  }
  reset() {
    this.#values.clear();
  }
  lines() {
    return [...this.#values].map(([k, v]) => fmt(this.name, k, v));
  }
}

export class Histogram extends Metric {
  #series = new Map<string, { buckets: number[]; sum: number; count: number }>();
  constructor(
    name: string,
    help: string,
    readonly buckets: number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  ) {
    super(name, help, "histogram");
  }
  observe(labels: Labels, value: number) {
    const k = labelKey(labels);
    let s = this.#series.get(k);
    if (!s) {
      s = { buckets: this.buckets.map(() => 0), sum: 0, count: 0 };
      this.#series.set(k, s);
    }
    this.buckets.forEach((b, i) => {
      if (value <= b) s.buckets[i]!++;
    });
    s.sum += value;
    s.count++;
  }
  lines() {
    const out: string[] = [];
    for (const [k, s] of this.#series) {
      const prefix = k ? `${k},` : "";
      this.buckets.forEach((b, i) => out.push(`${this.name}_bucket{${prefix}le="${b}"} ${s.buckets[i]}`));
      out.push(`${this.name}_bucket{${prefix}le="+Inf"} ${s.count}`);
      out.push(fmt(`${this.name}_sum`, k, s.sum), fmt(`${this.name}_count`, k, s.count));
    }
    return out;
  }
}

export class MetricsRegistry {
  #metrics = new Map<string, Metric>();
  #collectors: (() => Promise<void>)[] = [];

  #add<T extends Metric>(m: T): T {
    const existing = this.#metrics.get(m.name);
    if (existing) return existing as T;
    this.#metrics.set(m.name, m);
    return m;
  }
  counter(name: string, help: string) {
    return this.#add(new Counter(name, help));
  }
  gauge(name: string, help: string) {
    return this.#add(new Gauge(name, help));
  }
  histogram(name: string, help: string, buckets?: number[]) {
    return this.#add(new Histogram(name, help, buckets));
  }
  /** Runs before each scrape (e.g. reads queue depth). Failures don't break the scrape. */
  collect(fn: () => Promise<void>) {
    this.#collectors.push(fn);
  }
  async render(): Promise<string> {
    await Promise.all(this.#collectors.map((c) => c().catch(() => undefined)));
    const out: string[] = [];
    for (const m of this.#metrics.values()) {
      out.push(`# HELP ${m.name} ${m.help}`, `# TYPE ${m.name} ${m.type}`, ...m.lines());
    }
    const mem = process.memoryUsage();
    out.push("# HELP process_resident_memory_bytes Resident memory.", "# TYPE process_resident_memory_bytes gauge", `process_resident_memory_bytes ${mem.rss}`);
    out.push("# HELP process_uptime_seconds Process uptime.", "# TYPE process_uptime_seconds gauge", `process_uptime_seconds ${Math.round(process.uptime())}`);
    return out.join("\n") + "\n";
  }
}

/** Process-wide registry shared by core, api and worker code. */
export const metrics = new MetricsRegistry();

export const paymentWebhookLag = metrics.histogram(
  "shopkit_payment_webhook_lag_seconds",
  "Seconds from the order's payment session to the provider webhook being applied.",
  [1, 5, 15, 30, 60, 120, 300, 900, 1800, 3600],
);
export const paymentWebhooks = metrics.counter("shopkit_payment_webhooks_total", "Payment webhooks received, by provider and outcome.");
