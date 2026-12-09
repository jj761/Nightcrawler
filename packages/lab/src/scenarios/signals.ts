/** PromQL for the scenario manifestation signals (names from the M1 discovery, D-034). */
import type { ManifestCheck } from "@ns/shared";

const CALLS = "traces_span_metrics_calls_total";
const DURATION = "traces_span_metrics_duration_milliseconds_bucket";
const server = (svc: string) => `service_name="${svc}", span_kind="SPAN_KIND_SERVER"`;

export function signalQuery(signal: ManifestCheck["signal"], component: string): string {
  switch (signal) {
    case "error_ratio":
      return `(sum(rate(${CALLS}{${server(component)}, status_code="STATUS_CODE_ERROR"}[3m])) or vector(0)) / sum(rate(${CALLS}{${server(component)}}[3m]))`;
    case "p95_ms":
      return `histogram_quantile(0.95, sum by (le) (rate(${DURATION}{${server(component)}}[3m])))`;
    case "request_rate":
      return `sum(rate(${CALLS}{${server(component)}}[3m]))`;
    case "checkout_rate":
      return `sum(rate(${CALLS}{${server("checkout")}, span_name=~".*PlaceOrder", status_code!="STATUS_CODE_ERROR"}[5m]))`;
    case "up":
      return `max(ns_container_up{service="${component}"})`;
    case "restarts":
      return `sum(increase(ns_container_restarts_total{service="${component}"}[10m]))`;
    case "cpu_ratio":
      return `max(ns_container_cpu_ratio{service="${component}"})`;
    case "memory_ratio":
      // Peak over 5 minutes (D-049): a leak is cut short by GC or an OOM kill, so an instant read can miss it.
      return `max(max_over_time(ns_container_memory_bytes{service="${component}"}[5m]) / ns_container_memory_limit_bytes{service="${component}"})`;
    case "consumer_lag":
      return `max(kafka_consumer_group_lag_ratio{group="${component}", topic="orders"})`;
  }
}

/** Does `value` satisfy the check? `ratio_*` compares with the baseline (a zero baseline passes ratio_gt when value > 0). */
export function checkPasses(check: ManifestCheck, value: number | undefined, baseline: number | undefined): boolean {
  if (value === undefined || Number.isNaN(value)) {
    // A frozen or dead service stops reporting: that is a drop.
    return check.op === "ratio_lt" && baseline !== undefined && baseline > 0;
  }
  switch (check.op) {
    case "abs_gt":
      return value > check.value;
    case "abs_lt":
      return value < check.value;
    case "ratio_gt":
      if (baseline === undefined || Number.isNaN(baseline)) return false;
      return baseline <= 0 ? value > 0 : value / baseline > check.value;
    case "ratio_lt":
      if (baseline === undefined || Number.isNaN(baseline) || baseline <= 0) return false;
      return value / baseline < check.value;
  }
}

/** Golden signals for the recovery check (back within 20 % of baseline). */
export const GOLDEN = {
  rate: signalQuery("request_rate", "frontend"),
  errors: signalQuery("error_ratio", "frontend"),
  p95: signalQuery("p95_ms", "frontend"),
} as const;

export interface Golden {
  rate?: number;
  errors?: number;
  p95?: number;
}

/**
 * Recovered when frontend traffic is at least 80 % of baseline, errors within +2 points and p95 within
 * 20 % (+100 ms slack). Traffic above baseline is not a symptom: browser users keep ramping after the
 * baseline is read, so a two-sided rate check failed healthy labs (D-047).
 */
export function goldenRecovered(base: Golden, now: Golden): boolean {
  const ok = (v: number | undefined) => v !== undefined && !Number.isNaN(v);
  if (!ok(now.rate) || !ok(now.errors) || !ok(now.p95)) return false;
  const rateOk = !ok(base.rate) || base.rate === 0 || (now.rate as number) >= (base.rate as number) * 0.8;
  const errOk = (now.errors as number) <= (ok(base.errors) ? (base.errors as number) : 0) + 0.02;
  const p95Ok = !ok(base.p95) || (now.p95 as number) <= (base.p95 as number) * 1.2 + 100;
  return rateOk && errOk && p95Ok;
}
