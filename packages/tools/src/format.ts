/**
 * Output budget (PLAN §8.1): every result starts with `evidence_id: E<n>`,
 * stays under ~4,000 characters, downsamples series, truncates log lines and
 * states every cut. Text from the target system goes in `untrusted_text`.
 */
import { median, theilSenPerMin } from "@ns/prepass";
import type { Series } from "@ns/shared";
import { looksLikeInjection } from "@ns/shared";

export const MAX_RESULT_CHARS = 4000;
export const MAX_POINTS = 60;
export const MAX_SERIES = 8;
export const MAX_LINE_CHARS = 300;

export interface Untrusted {
  untrusted_text: string;
  possible_injection?: true;
}

/** Wrap target-system text: truncated to `max` chars, flagged when it looks like an instruction. */
export function untrusted(text: string, max = MAX_LINE_CHARS): Untrusted {
  const clean = text.replace(/\s+/g, " ").trim();
  const cut = clean.length > max ? `${clean.slice(0, max)}… [truncated ${clean.length - max} chars]` : clean;
  const out: Untrusted = { untrusted_text: cut };
  if (looksLikeInjection(clean)) out.possible_injection = true;
  return out;
}

export function iso(t: number): string {
  return new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Round to 3 significant digits, keeping integers whole. */
export function round(v: number): number {
  if (!Number.isFinite(v)) return v;
  if (Number.isInteger(v) || Math.abs(v) >= 1000) return Math.round(v);
  return Number(v.toPrecision(3));
}

export interface SeriesStats {
  min: number;
  max: number;
  mean: number;
  last: number;
  trend: string;
}

export function seriesStats(points: Array<[number, number]>): SeriesStats {
  const vs = points.map(([, v]) => v).filter(Number.isFinite);
  if (!vs.length) return { min: NaN, max: NaN, mean: NaN, last: NaN, trend: "no data" };
  const min = Math.min(...vs);
  const max = Math.max(...vs);
  const mean = vs.reduce((a, b) => a + b, 0) / vs.length;
  const last = vs[vs.length - 1] as number;
  const slope = theilSenPerMin(points);
  const span = Math.max(Math.abs(mean), max - min, 1e-9);
  const minutes = points.length > 1 ? ((points[points.length - 1] as [number, number])[0] - (points[0] as [number, number])[0]) / 60_000 : 0;
  const change = (slope * minutes) / span;
  let trend = "flat";
  if (change > 0.3) trend = "rising";
  else if (change < -0.3) trend = "falling";
  if (max > mean * 3 && max - min > 0 && last < max / 2) trend += ", with a spike";
  return { min: round(min), max: round(max), mean: round(mean), last: round(last), trend };
}

/** Downsample to at most `max` buckets by mean, keeping each bucket's min and max. */
export function downsample(points: Array<[number, number]>, max = MAX_POINTS): Array<[number, number]> {
  if (points.length <= max) return points.map(([t, v]) => [t, round(v)]);
  const size = Math.ceil(points.length / max);
  const out: Array<[number, number]> = [];
  for (let i = 0; i < points.length; i += size) {
    const chunk = points.slice(i, i + size).filter(([, v]) => Number.isFinite(v));
    if (!chunk.length) continue;
    const mean = chunk.reduce((a, [, v]) => a + v, 0) / chunk.length;
    out.push([(chunk[0] as [number, number])[0], round(mean)]);
  }
  return out;
}

export interface CompactSeries {
  labels: Record<string, string>;
  stats: SeriesStats;
  points: Array<[string, number]>;
}

/**
 * Keep the `max` series that deviate most from their own median, downsample
 * each, and report how much was cut.
 */
export function compactSeries(series: Series[], notes: string[], maxSeries = MAX_SERIES, maxPoints = MAX_POINTS): CompactSeries[] {
  const scored = series.map((s) => {
    const vs = s.points.map(([, v]) => v).filter(Number.isFinite);
    const med = median(vs);
    const dev = vs.length ? Math.max(...vs.map((v) => Math.abs(v - med))) : 0;
    return { s, dev };
  });
  scored.sort((a, b) => b.dev - a.dev);
  if (series.length > maxSeries) notes.push(`showing ${maxSeries} of ${series.length} series (largest deviation from their own median)`);
  let downsampled = false;
  const out = scored.slice(0, maxSeries).map(({ s }) => {
    const pts = downsample(s.points, maxPoints);
    if (pts.length < s.points.length) downsampled = true;
    const c: CompactSeries = { labels: s.labels, stats: seriesStats(s.points), points: pts.map(([t, v]) => [iso(t), v]) };
    return c;
  });
  if (downsampled) notes.push(`series downsampled to at most ${maxPoints} points (bucket means)`);
  return out;
}

/**
 * Render a tool result. When the JSON is over budget, the largest arrays are
 * cut from the end until it fits, and the cut is stated.
 */
export function renderResult(evidenceId: string, body: Record<string, unknown>, notes: string[] = []): string {
  const head = `evidence_id: ${evidenceId}`;
  const draft = { ...body, ...(notes.length ? { notes: [...notes] } : {}) };
  let text = JSON.stringify(draft);
  if (head.length + 1 + text.length <= MAX_RESULT_CHARS) return `${head}\n${text}`;
  const work = structuredClone<Record<string, unknown>>(body);
  const cutNotes = [...notes];
  const arrays = () =>
    Object.entries(work)
      .filter(([, v]) => Array.isArray(v) && (v as unknown[]).length > 1)
      .sort((a, b) => JSON.stringify(b[1]).length - JSON.stringify(a[1]).length);
  const dropped: Record<string, number> = {};
  for (let guard = 0; guard < 10_000; guard++) {
    const notesNow = [...cutNotes, ...Object.entries(dropped).map(([k, n]) => `${k}: ${n} more item(s) not shown (output budget)`)];
    text = JSON.stringify({ ...work, ...(notesNow.length ? { notes: notesNow } : {}) });
    if (head.length + 1 + text.length <= MAX_RESULT_CHARS) return `${head}\n${text}`;
    const target = arrays()[0];
    if (!target) break;
    (target[1] as unknown[]).pop();
    dropped[target[0]] = (dropped[target[0]] ?? 0) + 1;
  }
  return `${head}\n${text.slice(0, MAX_RESULT_CHARS - head.length - 40)}… [output truncated]`;
}
