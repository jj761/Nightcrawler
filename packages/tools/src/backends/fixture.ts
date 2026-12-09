/**
 * Fixture backends over a synthetic bundle (C16): a frozen clock and data
 * generated deterministically from a compact spec. Metrics are canned
 * responses picked by the first `match` regex that hits the query, filtered
 * by equality matchers on labels the series carry. Raw data: wrap with
 * `scrubBackends` like any other backend set.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AlertRecord, Backends, ContainerStatus, Deploy, DockerEvent, LogRecord, Series, ServiceConfig, Span, SpanKind, Trace } from "@ns/shared";

const MIN = 60_000;

interface SeriesSpec {
  labels: Record<string, string>;
  base: number;
  noise: number;
  shifts?: Array<{ atMin: number; value: number }>;
}
interface MetricsSpec {
  metricNames: string[];
  queries: Array<{ name: string; match: string; series: SeriesSpec[] }>;
}
interface SpanSpec {
  spanId: string;
  parent?: string;
  service: string;
  operation: string;
  kind: SpanKind;
  startSec: number;
  durationMs: number;
  error: boolean;
  statusMessage?: string;
  attributes: Record<string, string | number | boolean>;
}
interface LogsSpec {
  templates: Array<{ service: string; level: string; body: string; perMin: number; fromMin: number; toMin: number }>;
  records: Array<{ tMin: number; service: string; level: string; body: string; attributes: Record<string, string>; traceId?: string }>;
}

export interface FixtureManifest {
  name: string;
  now: string;
  dataFromMin: number;
  lookbackMin: number;
}

/** FNV-1a, then mulberry32: deterministic noise in [-1, 1). */
function noise(key: string, n: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  let a = (h ^ Math.imul(n, 0x9e3779b1)) >>> 0;
  a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
}

const read = <T>(dir: string, file: string): T => JSON.parse(readFileSync(join(dir, file), "utf8")) as T;

/** Equality matchers `label="value"` of a query (regex and negative matchers are ignored). */
function equalityMatchers(promql: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const m of promql.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"([^"]*)"/g)) out.push([m[1] as string, m[2] as string]);
  return out;
}

const CATS = ["travel", "books", "cookware", "telescopes", "binoculars", "accessories"];

function fill(body: string, key: string, n: number): string {
  return body
    .replace("{ms}", String(500 + Math.round((noise(key, n) + 1) * 1000)))
    .replace("{n}", String(20 + Math.round((noise(key, n + 1) + 1) * 40)))
    .replace("{id}", (Math.abs(noise(key, n + 2)) * 1e16).toString(16).slice(0, 8).padStart(8, "0"))
    .replace("{cat}", CATS[Math.floor(((noise(key, n + 3) + 1) / 2) * CATS.length) % CATS.length] as string);
}

export function loadFixtureManifest(dir: string): FixtureManifest {
  return read<FixtureManifest>(dir, "manifest.json");
}

export function fixtureBackends(dir: string): Backends {
  const manifest = loadFixtureManifest(dir);
  const now = Date.parse(manifest.now);
  const dataFrom = now + manifest.dataFromMin * MIN;
  const at = (min: number) => now + min * MIN;
  const metrics = read<MetricsSpec>(dir, "metrics.json");
  const queries = metrics.queries.map((q) => ({ ...q, re: new RegExp(q.match) }));

  const valueAt = (s: SeriesSpec, t: number): number => {
    let v = s.base;
    for (const sh of s.shifts ?? []) if (t >= at(sh.atMin)) v = sh.value;
    return v * (1 + s.noise * noise(JSON.stringify(s.labels), Math.floor(t / 15_000)));
  };
  const seriesFor = (promql: string): SeriesSpec[] => {
    const q = queries.find((x) => x.re.test(promql));
    if (!q) return [];
    const matchers = equalityMatchers(promql);
    return q.series.filter((s) => matchers.every(([k, v]) => !(k in s.labels) || s.labels[k] === v));
  };

  const traces: Trace[] = read<{ traces: Array<{ traceId: string; spans: SpanSpec[] }> }>(dir, "traces.json").traces.map((t) => ({
    traceId: t.traceId,
    spans: t.spans.map((s) => {
      const span: Span = {
        traceId: t.traceId,
        spanId: s.spanId,
        service: s.service,
        operation: s.operation,
        kind: s.kind,
        start: now + s.startSec * 1000,
        durationMs: s.durationMs,
        error: s.error,
        attributes: s.attributes,
      };
      if (s.parent) span.parentSpanId = s.parent;
      if (s.statusMessage) span.statusMessage = s.statusMessage;
      return span;
    }),
  }));

  const logsSpec = read<LogsSpec>(dir, "logs.json");
  const logs: LogRecord[] = [];
  logsSpec.templates.forEach((tpl, ti) => {
    for (let m = tpl.fromMin; m < tpl.toMin; m++) {
      for (let k = 0; k < tpl.perMin; k++) {
        const n = (m - manifest.dataFromMin) * 100 + k;
        logs.push({ t: at(m) + Math.floor((k * MIN) / tpl.perMin), service: tpl.service, level: tpl.level, body: fill(tpl.body, `${ti}`, n), attributes: {} });
      }
    }
  });
  for (const r of logsSpec.records) {
    const rec: LogRecord = { t: at(r.tMin), service: r.service, level: r.level, body: r.body, attributes: r.attributes };
    if (r.traceId) rec.traceId = r.traceId;
    logs.push(rec);
  }
  logs.sort((a, b) => a.t - b.t);

  const changes = read<{
    deploys: Array<Omit<Deploy, "t"> & { tMin: number }>;
    configs: ServiceConfig[];
  }>(dir, "changes.json");
  const deploys: Deploy[] = changes.deploys.map(({ tMin, ...d }) => ({ ...d, t: at(tMin) }));
  const infra = read<{
    events: Array<Omit<DockerEvent, "t"> & { tMin: number }>;
    containers: Array<Omit<ContainerStatus, "startedAt"> & { startedMin?: number }>;
  }>(dir, "infra.json");
  const events: DockerEvent[] = infra.events.map(({ tMin, ...e }) => ({ ...e, t: at(tMin) }));
  const alerts = read<{ alerts: Array<Omit<AlertRecord, "startsAt" | "state"> & { startsMin: number }> }>(dir, "alerts.json").alerts.map(
    ({ startsMin, ...a }): AlertRecord => ({ ...a, startsAt: at(startsMin), state: "firing" }),
  );

  const LEVEL = ["trace", "debug", "info", "warn", "error", "fatal"];
  const levelOk = (lvl: string, min?: string) => !min || LEVEL.indexOf(lvl) >= LEVEL.indexOf(min);
  const traceStart = (t: Trace) => Math.min(...t.spans.map((s) => s.start));
  const traceDuration = (t: Trace) => Math.max(...t.spans.map((s) => s.start + s.durationMs)) - traceStart(t);

  return {
    clock: { now: () => now },
    visibleFrom: () => now - manifest.lookbackMin * MIN,
    metrics: {
      instant(promql, t) {
        const tt = Math.min(t, now);
        if (tt < dataFrom) return Promise.resolve([]);
        return Promise.resolve(seriesFor(promql).map((s) => ({ labels: { ...s.labels }, t: tt, v: valueAt(s, tt) })));
      },
      range(promql, start, end, stepSec) {
        const out: Series[] = seriesFor(promql).map((s) => {
          const points: Array<[number, number]> = [];
          for (let t = start; t <= Math.min(end, now); t += stepSec * 1000) if (t >= dataFrom) points.push([t, valueAt(s, t)]);
          return { labels: { ...s.labels }, points };
        });
        return Promise.resolve(out.filter((s) => s.points.length));
      },
      metricNames: () => Promise.resolve([...metrics.metricNames]),
    },
    traces: {
      services: () => Promise.resolve([...new Set(traces.flatMap((t) => t.spans.map((s) => s.service)))].sort()),
      operations: (svc) => Promise.resolve([...new Set(traces.flatMap((t) => t.spans.filter((s) => s.service === svc).map((s) => s.operation)))].sort()),
      find(q) {
        const hits = traces
          .filter((t) => {
            const st = traceStart(t);
            if (st < q.start || st > q.end) return false;
            const mine = t.spans.filter((s) => s.service === q.service && (!q.operation || s.operation === q.operation));
            if (!mine.length) return false;
            if (q.errorsOnly && !t.spans.some((s) => s.error)) return false;
            if (q.minDurationMs !== undefined && traceDuration(t) < q.minDurationMs) return false;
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
        const needle = q.contains?.toLowerCase();
        const hits = logs
          .filter((r) => r.t >= q.start && r.t <= q.end && (!q.service || r.service === q.service) && levelOk(r.level, q.level) && (!needle || r.body.toLowerCase().includes(needle)))
          .reverse()
          .slice(0, q.limit);
        return Promise.resolve(structuredClone(hits));
      },
      scan(q) {
        const hits = logs.filter((r) => r.t >= q.start && r.t <= q.end && (!q.service || r.service === q.service) && levelOk(r.level, q.level)).slice(0, q.limit);
        return Promise.resolve(structuredClone(hits));
      },
    },
    events: {
      list: (s, e, svc) => Promise.resolve(events.filter((x) => x.t >= s && x.t <= e && (!svc || x.service === svc)).map((x) => ({ ...x }))),
    },
    deploys: {
      list: (s, e, svc) => Promise.resolve(deploys.filter((d) => d.t >= s && d.t <= e && (!svc || d.service === svc)).map((d) => ({ ...d }))),
      get: (id) => Promise.resolve(deploys.find((d) => d.id === id)),
    },
    configs: {
      get: (svc) => Promise.resolve(structuredClone(changes.configs.find((c) => c.service === svc))),
    },
    containers: {
      list: () =>
        Promise.resolve(
          infra.containers.map(({ startedMin, ...c }) => ({ ...c, limits: { ...c.limits }, ...(startedMin !== undefined ? { startedAt: at(startedMin) } : {}) })),
        ),
    },
    alerts: {
      list: (s, e) => Promise.resolve(alerts.filter((a) => a.startsAt >= s - 24 * 60 * MIN && a.startsAt <= e).map((a) => ({ ...a, labels: { ...a.labels } }))),
    },
  };
}
