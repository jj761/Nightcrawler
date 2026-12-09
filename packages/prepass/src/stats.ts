/** Robust statistics for the pre-pass (PLAN §8.2). */

export function median(xs: readonly number[]): number {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return NaN;
  const m = s.length >> 1;
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

/** Median absolute deviation (unscaled). */
export function mad(xs: readonly number[]): number {
  const m = median(xs);
  return median(xs.filter(Number.isFinite).map((x) => Math.abs(x - m)));
}

/**
 * Robust z-score of `current` against a baseline sample:
 * (current − median) / (1.4826·MAD + ε). ε keeps a perfectly flat baseline
 * from producing infinite scores: 5% of the baseline level, at least `floor`
 * (the smallest change that matters for the signal).
 */
export function robustZ(current: number, baseline: readonly number[], floor = 1e-6): number {
  if (!Number.isFinite(current)) return 0;
  const vals = baseline.filter(Number.isFinite);
  if (!vals.length) return 0;
  const m = median(vals);
  const eps = Math.max(Math.abs(m) * 0.05, floor);
  return (current - m) / (1.4826 * mad(vals) + eps);
}

/**
 * Onset by a one-sided CUSUM on standardized values: the first point where
 * the cumulative excess over `k` crosses `h`, walked back to where the run
 * began. Returns the onset timestamp, or undefined.
 */
export function cusumOnset(
  points: ReadonlyArray<readonly [number, number]>,
  baseline: readonly number[],
  opts: { k?: number; h?: number; direction?: "up" | "down"; floor?: number } = {},
): number | undefined {
  const k = opts.k ?? 0.5;
  const h = opts.h ?? 5;
  const sign = opts.direction === "down" ? -1 : 1;
  const vals = baseline.filter(Number.isFinite);
  if (!vals.length) return undefined;
  const m = median(vals);
  const scale = 1.4826 * mad(vals) + Math.max(Math.abs(m) * 0.05, opts.floor ?? 1e-6);
  let s = 0;
  let runStart: number | undefined;
  for (const [t, v] of points) {
    if (!Number.isFinite(v)) continue;
    const z = (sign * (v - m)) / scale;
    const next = Math.max(0, s + z - k);
    if (s === 0 && next > 0) runStart = t;
    s = next;
    if (s === 0) runStart = undefined;
    if (s > h) return runStart ?? t;
  }
  return undefined;
}

/** Theil–Sen slope per minute; pairs are subsampled for long series. */
export function theilSenPerMin(points: ReadonlyArray<readonly [number, number]>): number {
  const pts = points.filter(([, v]) => Number.isFinite(v));
  if (pts.length < 3) return 0;
  const stride = Math.max(1, Math.floor(pts.length / 40));
  const sample = pts.filter((_, i) => i % stride === 0);
  const slopes: number[] = [];
  for (let i = 0; i < sample.length; i++) {
    for (let j = i + 1; j < sample.length; j++) {
      const [t1, v1] = sample[i] as readonly [number, number];
      const [t2, v2] = sample[j] as readonly [number, number];
      if (t2 !== t1) slopes.push((v2 - v1) / ((t2 - t1) / 60_000));
    }
  }
  return slopes.length ? median(slopes) : 0;
}
