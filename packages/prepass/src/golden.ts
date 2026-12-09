/**
 * Golden-signal PromQL (names from the M1 discovery, D-034). Each query is
 * grouped by service, so one range query covers every component.
 */

const CALLS = "traces_span_metrics_calls_total";
const BUCKET = "traces_span_metrics_duration_milliseconds_bucket";
/** Requests a service handles: server spans, plus consumer spans for queue workers. */
const HANDLED = `span_kind=~"SPAN_KIND_SERVER|SPAN_KIND_CONSUMER"`;

export const SIGNALS = ["rate", "errors", "p95", "cpu", "memory", "restarts"] as const;
export type Signal = (typeof SIGNALS)[number];

export const SIGNAL_UNITS: Record<Signal, string> = {
  rate: "req/s",
  errors: "error ratio",
  p95: "ms",
  cpu: "of CPU limit",
  memory: "of memory limit",
  restarts: "restarts",
};

/** Smallest change that counts as meaningful per signal (keeps flat baselines from exploding z). */
export const SIGNAL_FLOOR: Record<Signal, number> = {
  rate: 0.05,
  errors: 0.01,
  p95: 10,
  cpu: 0.02,
  memory: 0.02,
  restarts: 0.25,
};

function sel(component?: string, extra = ""): string {
  const parts = [HANDLED];
  if (component) parts.push(`service_name="${component}"`);
  if (extra) parts.push(extra);
  return `{${parts.join(", ")}}`;
}

/** PromQL per signal, grouped by service (`service_name` for spans, `service` for the exporter). */
export function goldenQuery(signal: Signal, opts: { component?: string; window?: string } = {}): string {
  const w = opts.window ?? "3m";
  const c = opts.component;
  const svc = c ? `{service="${c}"}` : "";
  switch (signal) {
    case "rate":
      return `sum by (service_name) (rate(${CALLS}${sel(c)}[${w}]))`;
    case "errors":
      return (
        `(sum by (service_name) (rate(${CALLS}${sel(c, 'status_code="STATUS_CODE_ERROR"')}[${w}])) or (sum by (service_name) (rate(${CALLS}${sel(c)}[${w}])) * 0))` +
        ` / sum by (service_name) (rate(${CALLS}${sel(c)}[${w}]))`
      );
    case "p95":
      return `histogram_quantile(0.95, sum by (le, service_name) (rate(${BUCKET}${sel(c)}[${w}])))`;
    case "cpu":
      return `max by (service) (ns_container_cpu_ratio${svc})`;
    case "memory":
      return `max by (service) (ns_container_memory_bytes${svc} / ns_container_memory_limit_bytes${svc})`;
    case "restarts":
      return `sum by (service) (increase(ns_container_restarts_total${svc}[${w === "3m" ? "5m" : w}]))`;
  }
}

/** The component a series belongs to. */
export function seriesComponent(labels: Record<string, string>): string | undefined {
  return labels.service_name ?? labels.service;
}
