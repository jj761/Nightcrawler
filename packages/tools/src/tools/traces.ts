/** Trace tools: search, critical path, per-dependency latency. */
import { z } from "zod";
import type { Span, Trace } from "@ns/shared";
import { ToolError, defineTool } from "../tool.ts";
import { round, untrusted } from "../format.ts";
import { iso, lastMinutes, resolveRange, TimeText, WindowMin } from "./common.ts";
import { LOOKBACK_DELTA_MS } from "../promql-guard.ts";

const MIN = 60_000;

function root(t: Trace): Span | undefined {
  const ids = new Set(t.spans.map((s) => s.spanId));
  return t.spans.filter((s) => !s.parentSpanId || !ids.has(s.parentSpanId)).sort((a, b) => a.start - b.start)[0];
}

function traceSummary(t: Trace) {
  const r = root(t);
  const end = Math.max(...t.spans.map((s) => s.start + s.durationMs));
  const start = Math.min(...t.spans.map((s) => s.start));
  const err = t.spans.filter((s) => s.error).sort((a, b) => b.start - a.start)[0];
  return {
    trace_id: t.traceId,
    start: iso(start),
    root: r ? `${r.service} ${r.operation}` : "?",
    duration_ms: round(end - start),
    spans: t.spans.length,
    services: [...new Set(t.spans.map((s) => s.service))].sort(),
    ...(err
      ? { error_span: { service: err.service, operation: err.operation, ...(err.statusMessage ? { message: untrusted(err.statusMessage, 200) } : {}) } }
      : {}),
  };
}

export const findTraces = defineTool({
  name: "find_traces",
  description:
    "Find traces that include a service in a time range, optionally filtered by operation, errors only, or a minimum duration. Returns trace summaries (id, root operation, duration, error span, services).",
  input: z.object({
    service: z.string().min(1).max(60),
    operation: z.string().min(1).max(200).optional(),
    status: z.enum(["error", "any"]).optional().describe("error = only traces with an error span (default any)"),
    min_duration_ms: z.number().min(0).max(600_000).optional(),
    start: TimeText,
    end: TimeText.optional(),
    limit: z.number().int().min(1).max(20).optional().describe("At most 20 (default 10)"),
  }),
  roles: ["traces", "critic"],
  family: "traces",
  async execute(input, ctx, notes) {
    const [s, e] = resolveRange(ctx, input.start, input.end, notes);
    const services = await ctx.backends.traces.services();
    if (!services.includes(input.service)) throw new ToolError(`no traces for service "${input.service}"; services with traces: ${services.join(", ")}`);
    const traces = await ctx.backends.traces.find({
      service: input.service,
      ...(input.operation ? { operation: input.operation } : {}),
      ...(input.status === "error" ? { errorsOnly: true } : {}),
      ...(input.min_duration_ms !== undefined ? { minDurationMs: input.min_duration_ms } : {}),
      start: s,
      end: e,
      limit: input.limit ?? 10,
    });
    return { service: input.service, start: iso(s), end: iso(e), count: traces.length, traces: traces.map(traceSummary) };
  },
});

/** Self time = duration minus the union of its children's time inside it. */
function selfTime(span: Span, children: Span[]): number {
  const iv = children
    .map((c) => [Math.max(c.start, span.start), Math.min(c.start + c.durationMs, span.start + span.durationMs)] as [number, number])
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let curA = -Infinity;
  let curB = -Infinity;
  for (const [a, b] of iv) {
    if (a > curB) {
      if (curB > curA) covered += curB - curA;
      curA = a;
      curB = b;
    } else curB = Math.max(curB, b);
  }
  if (curB > curA) covered += curB - curA;
  return Math.max(0, span.durationMs - covered);
}

export const getTrace = defineTool({
  name: "get_trace",
  description:
    "One trace's critical path: the chain of spans that determined its duration, each with service, operation, duration, self time and error, followed by any other error spans (at most 40 spans).",
  input: z.object({ trace_id: z.string().min(8).max(64) }),
  roles: ["traces"],
  family: "traces",
  async execute(input, ctx, notes) {
    const t = await ctx.backends.traces.get(input.trace_id);
    if (!t) throw new ToolError(`trace ${input.trace_id} not found (it may be outside the visible window)`);
    const kids = new Map<string, Span[]>();
    for (const s of t.spans) if (s.parentSpanId) kids.set(s.parentSpanId, [...(kids.get(s.parentSpanId) ?? []), s]);
    const r = root(t);
    if (!r) throw new ToolError("trace has no root span");
    const path: Array<{ span: Span; depth: number }> = [];
    for (let cur: Span | undefined = r, depth = 0; cur && path.length < 40; depth++) {
      path.push({ span: cur, depth });
      const ch: Span[] = kids.get(cur.spanId) ?? [];
      cur = ch.sort((a, b) => b.start + b.durationMs - (a.start + a.durationMs))[0];
    }
    const onPath = new Set(path.map((p) => p.span.spanId));
    const extraErrors = t.spans.filter((s) => s.error && !onPath.has(s.spanId)).slice(0, Math.max(0, 40 - path.length));
    const view = (s: Span, depth?: number) => ({
      ...(depth !== undefined ? { depth } : {}),
      service: s.service,
      operation: s.operation,
      kind: s.kind,
      start: iso(s.start),
      duration_ms: round(s.durationMs),
      self_ms: round(selfTime(s, kids.get(s.spanId) ?? [])),
      error: s.error,
      ...(s.statusMessage ? { message: untrusted(s.statusMessage, 200) } : {}),
    });
    if (t.spans.length > path.length + extraErrors.length) notes.push(`${t.spans.length - path.length - extraErrors.length} other spans not shown`);
    return { trace_id: t.traceId, total_spans: t.spans.length, critical_path: path.map((p) => view(p.span, p.depth)), other_error_spans: extraErrors.map((s) => view(s)) };
  },
});

const CLIENT_BUCKET = "traces_service_graph_request_client_seconds_bucket";
const REQUESTS = "traces_service_graph_request_total";
const FAILED = "traces_service_graph_request_failed_total";

export const latencyBreakdown = defineTool({
  name: "latency_breakdown",
  description:
    "For one service, each downstream dependency it calls: request rate, error ratio, and p50/p95 latency seen by the caller, now (last window_min minutes) versus the 30 minutes before.",
  input: z.object({ service: z.string().min(1).max(60), window_min: WindowMin(10, 60) }),
  roles: ["traces"],
  family: "traces",
  async execute(input, ctx, notes) {
    const now = ctx.backends.clock.now();
    // Prometheus reads at least LOOKBACK_DELTA_MS behind an instant query, so every
    // query must fit, with that reach, inside the visible history (short in replay).
    const reachMin = LOOKBACK_DELTA_MS / MIN;
    const availMin = Math.floor((now - ctx.backends.visibleFrom()) / MIN);
    if (availMin < reachMin) throw new ToolError(`only ${availMin} min of history is visible; latency_breakdown needs at least ${reachMin}`);
    const asked = input.window_min ?? 10;
    const w = Math.min(asked, availMin);
    if (w < asked) notes.push(`window shortened to ${w} min: that is all the visible history`);
    const [start] = lastMinutes(ctx, w + 30, notes);
    const sel = `client="${input.service.replace(/"/g, "")}"`;
    const q = (expr: string, at: number, win: number) => ctx.backends.metrics.instant(expr.replaceAll("$W", `${Math.max(1, Math.round(win))}m`), at);
    const baseAt = now - w * MIN;
    const baseWin = Math.max(1, (baseAt - start) / MIN - 1);
    const hasBase = baseAt - Math.max(baseWin, reachMin) * MIN >= ctx.backends.visibleFrom();
    if (!hasBase) notes.push(`no "before" figures: not enough history before the last ${w} min`);
    const none = Promise.resolve([] as Awaited<ReturnType<typeof q>>);
    const [rate, fail, p50, p95, bp50, bp95] = await Promise.all([
      q(`sum by (server) (rate(${REQUESTS}{${sel}}[$W]))`, now, w),
      q(`sum by (server) (rate(${FAILED}{${sel}}[$W]))`, now, w),
      q(`histogram_quantile(0.5, sum by (le, server) (rate(${CLIENT_BUCKET}{${sel}}[$W])))`, now, w),
      q(`histogram_quantile(0.95, sum by (le, server) (rate(${CLIENT_BUCKET}{${sel}}[$W])))`, now, w),
      hasBase ? q(`histogram_quantile(0.5, sum by (le, server) (rate(${CLIENT_BUCKET}{${sel}}[$W])))`, baseAt, baseWin) : none,
      hasBase ? q(`histogram_quantile(0.95, sum by (le, server) (rate(${CLIENT_BUCKET}{${sel}}[$W])))`, baseAt, baseWin) : none,
    ]);
    const by = (xs: typeof rate) => new Map(xs.map((x) => [x.labels.server as string, x.v]));
    const [mf, m50, m95, b50, b95] = [by(fail), by(p50), by(p95), by(bp50), by(bp95)];
    const ms = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? "no data" : round(v * 1000));
    const deps = rate
      .filter((r) => r.labels.server)
      .map((r) => {
        const s = r.labels.server as string;
        return {
          dependency: s,
          rate_per_s: round(r.v),
          error_ratio: r.v > 0 ? round((mf.get(s) ?? 0) / r.v) : 0,
          p50_ms: { now: ms(m50.get(s)), before: ms(b50.get(s)) },
          p95_ms: { now: ms(m95.get(s)), before: ms(b95.get(s)) },
        };
      })
      .sort((a, b) => (typeof b.p95_ms.now === "number" ? b.p95_ms.now : 0) - (typeof a.p95_ms.now === "number" ? a.p95_ms.now : 0));
    if (!deps.length) notes.push(`no calls from ${input.service} to other services in the last ${w} min`);
    return { service: input.service, window_min: w, dependencies: deps };
  },
});
