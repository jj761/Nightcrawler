/**
 * Real-derived mini bundle (C15): a recorded dev bundle cut down to a few
 * services and the last minutes before investigationNow, plus canned PromQL
 * responses captured from its replay Prometheus. Tests then run every tool on
 * real data with no Docker. The synthetic mini fixture stays for the scrubber
 * edge cases it was built to cover (D-059).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InstantSample, Labels, MetricsBackend, Series } from "@ns/shared";
import type { BundleData } from "../bundle/io.ts";
import type { BundleManifest } from "../bundle/manifest.ts";

export const CANNED_FILE = "metrics.canned.json";

/** Label names that name a service in our metrics. */
const SERVICE_LABELS = ["service", "service_name", "component", "client", "server", "container", "job"];

export function keepLabels(labels: Labels, services: ReadonlySet<string>): boolean {
  return SERVICE_LABELS.every((k) => labels[k] === undefined || services.has(labels[k]));
}

/** Cut a bundle to `services` and the last `minutes` before investigationNow. */
export function cutBundle(
  data: BundleData,
  manifest: BundleManifest,
  services: readonly string[],
  minutes: number,
  caps = { traces: 60, logs: 200 },
): { data: BundleData; times: BundleManifest["times"] } {
  const set = new Set(services);
  const now = Date.parse(manifest.times.investigationNow);
  const from = Math.max(Date.parse(manifest.times.visibleFrom), now - minutes * 60_000);
  const inWin = (t: number) => t >= from && t <= now;
  const traces = data.traces
    .map((t) => ({ ...t, spans: t.spans.filter((s) => set.has(s.service) && inWin(s.start)) }))
    .filter((t) => t.spans.length > 0)
    .map((t) => {
      // Spans whose parent was cut become roots, so every trace stays a tree.
      const ids = new Set(t.spans.map((s) => s.spanId));
      return {
        ...t,
        spans: t.spans.map((s) => {
          if (s.parentSpanId && !ids.has(s.parentSpanId)) {
            const { parentSpanId: _drop, ...rest } = s;
            return rest;
          }
          return s;
        }),
      };
    });
  // Keep error traces first, then the rest in time order, up to the cap.
  traces.sort((a, b) => Number(b.spans.some((s) => s.error)) - Number(a.spans.some((s) => s.error)) || (a.spans[0]?.start ?? 0) - (b.spans[0]?.start ?? 0));
  const logs = data.logs.filter((l) => set.has(l.service) && inWin(l.t));
  const errorsFirst = [...logs.filter((l) => l.level === "error" || l.level === "warn"), ...logs.filter((l) => l.level !== "error" && l.level !== "warn")];
  const cut: BundleData = {
    alerts: data.alerts.filter((a) => !a.labels.service || set.has(a.labels.service)),
    traces: traces.slice(0, caps.traces),
    logs: errorsFirst.slice(0, caps.logs).sort((a, b) => a.t - b.t),
    events: data.events.filter((e) => set.has(e.service)),
    deploys: data.deploys.filter((d) => set.has(d.service)),
    configs: data.configs.filter((c) => set.has(c.service)),
    containers: data.containers.filter((c) => set.has(c.service)),
    topology: data.topology.filter((e) => set.has(e.from) && set.has(e.to)),
  };
  return { data: cut, times: { ...manifest.times, visibleFrom: new Date(from).toISOString() } };
}

type CannedQuery = { kind: "instant"; promql: string; at: number } | { kind: "range"; promql: string; start: number; end: number; step: number } | { kind: "names" };
type CannedEntry =
  | { kind: "instant"; promql: string; at: number; result: InstantSample[] }
  | { kind: "range"; promql: string; start: number; end: number; step: number; result: Series[] }
  | { kind: "names"; result: string[] };

const key = (q: CannedQuery) => JSON.stringify(q);
const queryOf = (e: CannedEntry): CannedQuery => {
  const { result: _r, ...q } = e;
  return q;
};

/**
 * Wrap a metrics backend and remember every answer, keeping only series about
 * `services`. Errors are not recorded; the canned backend raises them again
 * as "no canned response".
 */
export function recordingMetrics(inner: MetricsBackend, services: ReadonlySet<string>): MetricsBackend & { entries(): CannedEntry[] } {
  const seen = new Map<string, CannedEntry>();
  return {
    async instant(promql, at) {
      const result = (await inner.instant(promql, at)).filter((s) => keepLabels(s.labels, services));
      seen.set(key({ kind: "instant", promql, at }), { kind: "instant", promql, at, result });
      return result;
    },
    async range(promql, start, end, step) {
      const result = (await inner.range(promql, start, end, step)).filter((s) => keepLabels(s.labels, services));
      seen.set(key({ kind: "range", promql, start, end, step }), { kind: "range", promql, start, end, step, result });
      return result;
    },
    async metricNames() {
      const result = await inner.metricNames();
      seen.set(key({ kind: "names" }), { kind: "names", result });
      return result;
    },
    entries: () => [...seen.values()],
  };
}

export function writeCanned(dir: string, entries: CannedEntry[]): void {
  writeFileSync(join(dir, CANNED_FILE), `${JSON.stringify({ entries }, null, 0)}\n`);
}

/** A metrics backend that answers only the recorded queries. */
export function cannedMetrics(dir: string): MetricsBackend {
  const { entries } = JSON.parse(readFileSync(join(dir, CANNED_FILE), "utf8")) as { entries: CannedEntry[] };
  const byKey = new Map(entries.map((e) => [key(queryOf(e)), e]));
  const get = (k: CannedQuery) => {
    const e = byKey.get(key(k));
    if (!e) throw new Error(`no canned response for ${JSON.stringify(k).slice(0, 200)}`);
    return e.result;
  };
  return {
    instant: (promql, at) => Promise.resolve(get({ kind: "instant", promql, at }) as InstantSample[]),
    range: (promql, start, end, step) => Promise.resolve(get({ kind: "range", promql, start, end, step }) as Series[]),
    metricNames: () => Promise.resolve(get({ kind: "names" }) as string[]),
  };
}
