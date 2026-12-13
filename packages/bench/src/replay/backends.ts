/**
 * Replay backends (PLAN §7.2): a frozen clock at investigationNow and every
 * read clamped to [visibleFrom, investigationNow]. Metrics go to a replay
 * Prometheus over the campaign snapshot, behind the look-back guard. The
 * bundle data is already scrubbed; the scrubbing wrapper is applied again
 * anyway so the leakage rules hold even for older bundles.
 */
import type { AlertRecord, Backends, MetricsBackend, Span, Trace } from "@ns/shared";
import { analyzeLookback, guardQuery, liveBackends, scrubBackends } from "@ns/tools";
import type { BundleData } from "../bundle/io.ts";
import type { BundleManifest } from "../bundle/manifest.ts";

export interface ReplayWindow {
  visibleFrom: number;
  investigationNow: number;
}

export function replayWindow(m: BundleManifest): ReplayWindow {
  return { visibleFrom: Date.parse(m.times.visibleFrom), investigationNow: Date.parse(m.times.investigationNow) };
}

/** Prometheus at `url`, with instant queries forced ≤ now and ranges clamped to the window. */
export function replayMetrics(url: string, w: ReplayWindow): MetricsBackend {
  const prom = liveBackends({ prometheus: url, jaeger: "", opensearch: "", alertmanager: "", controller: "", controllerToken: "" }).metrics;
  const guard = (q: string, at: number) => {
    const g = guardQuery(q, at, w.visibleFrom);
    if (!g.ok) throw new Error(g.reason);
  };
  return {
    async instant(q, at) {
      const t = Math.min(at, w.investigationNow);
      guard(q, t);
      return prom.instant(q, t);
    },
    async range(q, start, end, step) {
      // Start no earlier than the query's own reach allows (as prom_query_range does).
      const lb = analyzeLookback(q);
      if (!lb.ok) throw new Error(lb.reason);
      const s = Math.max(start, w.visibleFrom + lb.lookback.reachMs);
      const e = Math.min(end, w.investigationNow);
      if (s >= e) return [];
      guard(q, s);
      return prom.range(q, s, e, step);
    },
    metricNames: () => prom.metricNames(),
  };
}

/** Metrics backend for bundles replayed without a Prometheus (fixture-style tests, audits of non-metric tools). */
export const NO_METRICS: MetricsBackend = {
  instant: () => Promise.reject(new Error("metrics are not available in this replay")),
  range: () => Promise.reject(new Error("metrics are not available in this replay")),
  metricNames: () => Promise.resolve([]),
};

const inWindow = (t: number, w: ReplayWindow) => t >= w.visibleFrom && t <= w.investigationNow;

/** Drop spans that start after now and clip durations that run past it. */
function clipTrace(t: Trace, w: ReplayWindow): Trace | undefined {
  const spans: Span[] = t.spans
    .filter((s) => s.start <= w.investigationNow && s.start >= w.visibleFrom)
    .map((s) => (s.start + s.durationMs > w.investigationNow ? { ...s, durationMs: w.investigationNow - s.start } : s));
  return spans.length ? { traceId: t.traceId, spans } : undefined;
}

export function replayBackends(data: BundleData, w: ReplayWindow, metrics: MetricsBackend = NO_METRICS): Backends {
  const traces = data.traces.map((t) => clipTrace(t, w)).filter((t): t is Trace => t !== undefined);
  const logs = data.logs.filter((r) => inWindow(r.t, w)).sort((a, b) => a.t - b.t);
  const events = data.events.filter((e) => inWindow(e.t, w));
  const deploys = data.deploys.filter((d) => d.t <= w.investigationNow);
  // An alert that resolved after now is still firing at now.
  const alerts: AlertRecord[] = data.alerts
    .filter((a) => a.startsAt <= w.investigationNow)
    .map((a) => {
      if (a.endsAt === undefined || a.endsAt <= w.investigationNow) return a;
      const copy: AlertRecord = { ...a, state: "firing" };
      delete copy.endsAt;
      return copy;
    });
  const traceStart = (t: Trace) => Math.min(...t.spans.map((s) => s.start));
  const traceEnd = (t: Trace) => Math.max(...t.spans.map((s) => s.start + s.durationMs));
  const LEVEL = ["trace", "debug", "info", "warn", "error", "fatal"];
  const levelOk = (lvl: string, min?: string) => !min || LEVEL.indexOf(lvl) >= LEVEL.indexOf(min);
  const clampS = (s: number) => Math.max(s, w.visibleFrom);
  const clampE = (e: number) => Math.min(e, w.investigationNow);

  const raw: Backends = {
    clock: { now: () => w.investigationNow },
    visibleFrom: () => w.visibleFrom,
    metrics,
    traces: {
      services: () => Promise.resolve([...new Set(traces.flatMap((t) => t.spans.map((s) => s.service)))].sort()),
      operations: (svc) => Promise.resolve([...new Set(traces.flatMap((t) => t.spans.filter((s) => s.service === svc).map((s) => s.operation)))].sort()),
      find(q) {
        const s = clampS(q.start);
        const e = clampE(q.end);
        const hits = traces
          .filter((t) => {
            const st = traceStart(t);
            if (st < s || st > e) return false;
            if (!t.spans.some((x) => x.service === q.service && (!q.operation || x.operation === q.operation))) return false;
            if (q.errorsOnly && !t.spans.some((x) => x.error)) return false;
            if (q.minDurationMs !== undefined && traceEnd(t) - st < q.minDurationMs) return false;
            return true;
          })
          .sort((a, b) => traceStart(b) - traceStart(a))
          .slice(0, q.limit);
        return Promise.resolve(structuredClone(hits));
      },
      get: (id) => Promise.resolve(structuredClone(traces.find((t) => t.traceId === id))),
    },
    logs: {
      search(q) {
        const s = clampS(q.start);
        const e = clampE(q.end);
        const needle = q.contains?.toLowerCase();
        const out = [];
        for (let i = logs.length - 1; i >= 0 && out.length < q.limit; i--) {
          const r = logs[i];
          if (!r || r.t < s) break;
          if (r.t > e || (q.service && r.service !== q.service) || !levelOk(r.level, q.level) || (needle && !r.body.toLowerCase().includes(needle))) continue;
          out.push(r);
        }
        return Promise.resolve(structuredClone(out));
      },
      scan(q) {
        const s = clampS(q.start);
        const e = clampE(q.end);
        const out = [];
        for (const r of logs) {
          if (out.length >= q.limit || r.t > e) break;
          if (r.t < s || (q.service && r.service !== q.service) || !levelOk(r.level, q.level)) continue;
          out.push(r);
        }
        return Promise.resolve(structuredClone(out));
      },
    },
    events: { list: (s, e, svc) => Promise.resolve(events.filter((x) => x.t >= clampS(s) && x.t <= clampE(e) && (!svc || x.service === svc)).map((x) => ({ ...x }))) },
    deploys: {
      list: (s, e, svc) => Promise.resolve(deploys.filter((d) => d.t >= clampS(s) && d.t <= clampE(e) && (!svc || d.service === svc)).map((d) => ({ ...d }))),
      get: (id) => Promise.resolve(deploys.find((d) => d.id === id)),
    },
    configs: { get: (svc) => Promise.resolve(structuredClone(data.configs.find((c) => c.service === svc))) },
    containers: { list: () => Promise.resolve(structuredClone(data.containers)) },
    alerts: { list: (s, e) => Promise.resolve(alerts.filter((a) => a.startsAt <= clampE(e) && (a.endsAt ?? Infinity) >= s).map((a) => structuredClone(a))) },
  };
  return scrubBackends(raw);
}
