/**
 * Deterministic pre-pass (PLAN §8.2), run before any LLM call: topology,
 * golden signals per component, robust anomaly ranking with CUSUM onset,
 * Drain log-pattern diffs for the most anomalous components, and recent
 * deploys. Reads only scrubbed backends.
 */
import type { Backends, Deploy, Series } from "@ns/shared";
import { diffPatterns, type PatternDiff } from "./drain.ts";
import { SIGNAL_FLOOR, SIGNALS, goldenQuery, seriesComponent, type Signal } from "./golden.ts";
import { cusumOnset, median, robustZ } from "./stats.ts";
import { computeTopology, type Edge } from "./topology.ts";

const MIN = 60_000;
/** How far before its evaluation time a golden-signal query reads (PromQL look-back guard). */
export const QUERY_REACH_MS = 5 * MIN;

export interface SignalScore {
  baseline: number;
  current: number;
  z: number;
  onset?: number;
}

export interface ComponentScore {
  component: string;
  maxAbsZ: number;
  /** Signal with the largest |z| */
  signal: Signal | undefined;
  onset?: number;
  signals: Partial<Record<Signal, SignalScore>>;
}

export interface PrepassSummary {
  now: number;
  windows: { baseline: [number, number]; current: [number, number] };
  ranking: ComponentScore[];
  topology: Edge[];
  logPatterns: Array<{ component: string; patterns: PatternDiff[] }>;
  deploys: Deploy[];
  notes: string[];
}

export interface PrepassOptions {
  /** Components to score (the canonical targets, minus `traffic`). */
  components: readonly string[];
  /** Replay: when the first page alert fired. The baseline then ends 6 minutes before it. */
  alertFiredAt?: number;
  staticEdges?: ReadonlyArray<{ from: string; to: string }>;
  /** How many top components get log-pattern mining (default 5). */
  logComponents?: number;
  /** Cap on log records read per component and window (default 3000). */
  logLimit?: number;
}

/** Baseline and current windows (PLAN §8.2), clamped to the visible window. */
export function prepassWindows(now: number, visibleFrom: number, alertFiredAt?: number): { baseline: [number, number]; current: [number, number] } {
  const current: [number, number] = [now - 10 * MIN, now];
  let baseline: [number, number] =
    alertFiredAt !== undefined ? [visibleFrom, alertFiredAt - 6 * MIN] : [now - 40 * MIN, now - 15 * MIN];
  // Golden-signal queries read up to 5 minutes back (rate windows, lookback delta).
  const earliest = visibleFrom + QUERY_REACH_MS;
  baseline = [Math.max(baseline[0], earliest), Math.max(Math.min(baseline[1], current[0]), earliest)];
  return { baseline, current };
}

function split(points: Array<[number, number]>, [bs, be]: [number, number], [cs, ce]: [number, number]) {
  const base = points.filter(([t]) => t >= bs && t <= be).map(([, v]) => v);
  const cur = points.filter(([t]) => t >= cs && t <= ce).map(([, v]) => v);
  return { base, cur };
}

export async function runPrepass(b: Backends, opts: PrepassOptions): Promise<PrepassSummary> {
  const now = b.clock.now();
  const visibleFrom = b.visibleFrom();
  const windows = prepassWindows(now, visibleFrom, opts.alertFiredAt);
  const notes: string[] = [];
  const baselineMin = (windows.baseline[1] - windows.baseline[0]) / MIN;
  if (baselineMin < 5) notes.push(`baseline window is only ${Math.round(baselineMin)} min; scores are less reliable`);

  const start = windows.baseline[0];
  const results = await Promise.allSettled(SIGNALS.map((s) => b.metrics.range(goldenQuery(s), start, now, 60)));
  const bySignal = new Map<Signal, Series[]>();
  SIGNALS.forEach((s, i) => {
    const r = results[i] as PromiseSettledResult<Series[]>;
    if (r.status === "fulfilled") bySignal.set(s, r.value);
    else notes.push(`${s} query failed: ${String(r.reason).slice(0, 120)}`);
  });

  const scores = new Map<string, ComponentScore>();
  for (const c of opts.components) scores.set(c, { component: c, maxAbsZ: 0, signal: undefined, signals: {} });
  for (const [signal, series] of bySignal) {
    for (const s of series) {
      const comp = seriesComponent(s.labels);
      const score = comp ? scores.get(comp) : undefined;
      if (!score) continue;
      const { base, cur } = split(s.points, windows.baseline, windows.current);
      if (!cur.length) continue;
      // A missing baseline (e.g. no errors at all) counts as zero for counters and ratios.
      const baseVals = base.length ? base : [0];
      const current = cur.reduce((a, v) => a + v, 0) / cur.length;
      const floor = SIGNAL_FLOOR[signal];
      const z = robustZ(current, baseVals, floor);
      const onsetPoints = s.points.filter(([t]) => t > windows.baseline[1]);
      const onset = Math.abs(z) >= 3 ? cusumOnset(onsetPoints, baseVals, { direction: z >= 0 ? "up" : "down", floor }) : undefined;
      const entry: SignalScore = { baseline: median(baseVals), current, z };
      if (onset !== undefined) entry.onset = onset;
      score.signals[signal] = entry;
      if (Math.abs(z) > score.maxAbsZ) {
        score.maxAbsZ = Math.abs(z);
        score.signal = signal;
      }
    }
  }
  for (const sc of scores.values()) {
    const onsets = Object.values(sc.signals)
      .filter((v) => Math.abs(v.z) >= 3 && v.onset !== undefined)
      .map((v) => v.onset as number);
    if (onsets.length) sc.onset = Math.min(...onsets);
  }
  const ranking = [...scores.values()].sort(
    (a, b) => b.maxAbsZ - a.maxAbsZ || (a.onset ?? Infinity) - (b.onset ?? Infinity) || a.component.localeCompare(b.component),
  );

  const [topology, deploys] = await Promise.all([
    computeTopology(b.metrics, now, 15, opts.staticEdges ?? []).catch((e: unknown) => {
      notes.push(`topology unavailable: ${String(e).slice(0, 120)}`);
      return [] as Edge[];
    }),
    b.deploys.list(Math.max(now - 60 * MIN, visibleFrom), now).catch((e: unknown) => {
      notes.push(`deploys unavailable: ${String(e).slice(0, 120)}`);
      return [] as Deploy[];
    }),
  ]);

  const logLimit = opts.logLimit ?? 3000;
  const top = ranking.filter((r) => r.maxAbsZ >= 3).slice(0, opts.logComponents ?? 5);
  const logPatterns = await Promise.all(
    top.map(async ({ component }) => {
      try {
        const [base, cur] = await Promise.all([
          b.logs.scan({ service: component, start: windows.baseline[0], end: windows.baseline[1], limit: logLimit }),
          b.logs.scan({ service: component, start: windows.current[0], end: windows.current[1], limit: logLimit }),
        ]);
        const patterns = diffPatterns(
          base.map((r) => ({ t: r.t, text: r.body })),
          cur.map((r) => ({ t: r.t, text: r.body })),
          Math.max(baselineMin, 1),
          (windows.current[1] - windows.current[0]) / MIN,
        ).slice(0, 5);
        return { component, patterns };
      } catch (e) {
        notes.push(`logs for ${component} unavailable: ${String(e).slice(0, 120)}`);
        return { component, patterns: [] };
      }
    }),
  );

  return { now, windows, ranking, topology, logPatterns: logPatterns.filter((l) => l.patterns.length), deploys, notes };
}
