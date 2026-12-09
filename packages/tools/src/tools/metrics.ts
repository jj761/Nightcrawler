/** Metrics tools: PromQL, metric discovery, golden signals, container resources. */
import { z } from "zod";
import { SIGNAL_FLOOR, SIGNAL_UNITS, SIGNALS, goldenQuery, median, robustZ } from "@ns/prepass";
import { ToolError, defineTool, type ToolContext } from "../tool.ts";
import { compactSeries, round } from "../format.ts";
import { analyzeLookback, guardQuery } from "../promql-guard.ts";
import { hiddenQueryReason } from "../scrub.ts";
import { component, iso, lastMinutes, parseTime, resolveRange, TimeText, WindowMin } from "./common.ts";

const MIN = 60_000;
const MAX_INSTANT_SERIES = 20;

function checkQuery(ctx: ToolContext, promql: string, evalStart: number): void {
  const hidden = hiddenQueryReason(promql);
  if (hidden) throw new ToolError(hidden);
  const g = guardQuery(promql, evalStart, ctx.backends.visibleFrom());
  if (!g.ok) throw new ToolError(g.reason);
}

export const promQuery = defineTool({
  name: "prom_query",
  description:
    "Run an instant PromQL query (at most 20 series returned). Span metrics: traces_span_metrics_calls_total and traces_span_metrics_duration_milliseconds_bucket (labels service_name, span_name, span_kind, status_code). Container metrics: ns_container_cpu_ratio, ns_container_memory_bytes, ns_container_memory_limit_bytes, ns_container_restarts_total, ns_container_up (label service). Use rate windows of 3m or more: samples arrive about once a minute.",
  input: z.object({
    promql: z.string().min(1).max(1000),
    at: TimeText.optional().describe("Evaluation time (default now)"),
  }),
  roles: ["metrics", "critic"],
  family: "metrics",
  async execute(input, ctx, notes) {
    const now = ctx.backends.clock.now();
    let at = input.at ? parseTime(input.at, now) : now;
    if (at > now) {
      notes.push("time moved to now; there is no data from the future");
      at = now;
    }
    checkQuery(ctx, input.promql, at);
    const samples = await ctx.backends.metrics.instant(input.promql, at);
    if (samples.length > MAX_INSTANT_SERIES) notes.push(`showing ${MAX_INSTANT_SERIES} of ${samples.length} series (largest values first)`);
    const shown = [...samples].sort((a, b) => Math.abs(b.v) - Math.abs(a.v)).slice(0, MAX_INSTANT_SERIES);
    return { at: iso(at), result: shown.map((s) => ({ labels: s.labels, value: round(s.v) })) };
  },
});

export const promQueryRange = defineTool({
  name: "prom_query_range",
  description:
    "Run a PromQL range query. Returns up to 8 series (largest deviation first), each downsampled to ≤60 points with min/max/mean/last and a trend note. Same metrics as prom_query.",
  input: z.object({
    promql: z.string().min(1).max(1000),
    start: TimeText,
    end: TimeText.optional().describe("End time (default now)"),
    step_sec: z.number().int().min(15).max(3600).optional().describe("Resolution in seconds (default: about 120 points over the range)"),
  }),
  roles: ["metrics", "critic"],
  family: "metrics",
  async execute(input, ctx, notes) {
    const [start, e] = resolveRange(ctx, input.start, input.end, notes);
    let s = start;
    const lb = analyzeLookback(input.promql);
    if (lb.ok) {
      const earliest = ctx.backends.visibleFrom() + lb.lookback.reachMs;
      if (s < earliest && earliest < e) {
        notes.push(`start moved to ${iso(earliest)}: the query reads ${Math.round(lb.lookback.reachMs / 60_000)} min back, which must stay inside the visible data`);
        s = earliest;
      }
    }
    checkQuery(ctx, input.promql, s);
    const step = input.step_sec ?? Math.max(15, Math.ceil((e - s) / 1000 / 120 / 15) * 15);
    const series = await ctx.backends.metrics.range(input.promql, s, e, step);
    return { start: iso(s), end: iso(e), step_sec: step, series: compactSeries(series, notes) };
  },
});

export const listMetrics = defineTool({
  name: "list_metrics",
  description: "List metric names matching a regular expression (at most 100).",
  input: z.object({ match: z.string().min(1).max(200).describe("Regular expression, e.g. 'kafka_consumer|redis_'") }),
  roles: ["metrics"],
  family: "metrics",
  async execute(input, ctx, notes) {
    let re: RegExp;
    try {
      re = new RegExp(input.match, "i");
    } catch {
      throw new ToolError(`invalid regular expression: ${input.match}`);
    }
    const names = (await ctx.backends.metrics.metricNames()).filter((n) => re.test(n)).sort();
    if (names.length > 100) notes.push(`showing 100 of ${names.length} names; narrow the pattern`);
    return { count: names.length, names: names.slice(0, 100) };
  },
});

function fmtSignal(v: number): number | string {
  if (!Number.isFinite(v)) return "no data";
  return round(v);
}

export const goldenSignals = defineTool({
  name: "golden_signals",
  description:
    "Golden signals of one component (request rate, error ratio, p95 latency, CPU and memory ratio of its limits, restarts): the mean over the last window_min minutes versus the median of the 30 minutes before, with a robust z-score.",
  input: z.object({ component: z.string().min(1).max(60), window_min: WindowMin(10, 60) }),
  roles: ["metrics", "infra"],
  family: "metrics",
  async execute(input, ctx, notes) {
    const c = component(input.component);
    const w = input.window_min ?? 10;
    const now = ctx.backends.clock.now();
    const [start] = lastMinutes(ctx, w + 30, notes);
    const cutoff = now - w * MIN;
    const out: Record<string, unknown> = {};
    await Promise.all(
      SIGNALS.map(async (sig) => {
        const q = goldenQuery(sig, { component: c });
        // The queries' own rate windows (≤5m) must not reach before the visible data.
        const from = Math.min(Math.max(start, ctx.backends.visibleFrom() + 5 * MIN), now - MIN);
        const series = await ctx.backends.metrics.range(q, from, now, 60);
        const pts = series.flatMap((s) => s.points);
        const base = pts.filter(([t]) => t < cutoff).map(([, v]) => v);
        const cur = pts.filter(([t]) => t >= cutoff).map(([, v]) => v);
        if (!cur.length) {
          out[sig] = { unit: SIGNAL_UNITS[sig], current: "no data" };
          return;
        }
        const current = cur.reduce((a, v) => a + v, 0) / cur.length;
        const baseVals = base.length ? base : [0];
        out[sig] = {
          unit: SIGNAL_UNITS[sig],
          baseline: fmtSignal(median(baseVals)),
          current: fmtSignal(current),
          z: round(robustZ(current, baseVals, SIGNAL_FLOOR[sig])),
        };
      }),
    );
    return { component: c, window_min: w, baseline_window: `${iso(start)} – ${iso(cutoff)}`, signals: out };
  },
});

export const containerResources = defineTool({
  name: "container_resources",
  description: "CPU and memory of one component's container as a fraction of its limits over the window, with restarts.",
  input: z.object({ component: z.string().min(1).max(60), window_min: WindowMin(30, 360) }),
  roles: ["infra"],
  family: "infra",
  async execute(input, ctx, notes) {
    const c = component(input.component);
    const [s, e] = lastMinutes(ctx, input.window_min ?? 30, notes);
    const step = Math.max(15, Math.ceil((e - s) / 1000 / 120 / 15) * 15);
    const [cpu, mem, restarts] = await Promise.all([
      ctx.backends.metrics.range(goldenQuery("cpu", { component: c }), s, e, step),
      ctx.backends.metrics.range(goldenQuery("memory", { component: c }), s, e, step),
      ctx.backends.metrics.instant(`max(ns_container_restarts_total{service="${c}"})`, e),
    ]);
    return {
      component: c,
      start: iso(s),
      end: iso(e),
      cpu_ratio: compactSeries(cpu, notes, 1)[0] ?? "no data",
      memory_ratio: compactSeries(mem, notes, 1)[0] ?? "no data",
      restarts_total: restarts[0] ? round(restarts[0].v) : "no data",
    };
  },
});
