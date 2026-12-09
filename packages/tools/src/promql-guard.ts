/**
 * Look-back guard (PLAN §7.2): a query may not read data from before the
 * visible window. Range selectors `[d]`, subqueries `[d:s]` and `offset d`
 * are pulled out of the query text (string literals skipped); `@` is
 * rejected outright. Live mode uses the same rule with a 6-hour window.
 */

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000, y: 31_536_000_000 };

/** Parse a PromQL duration such as `5m`, `1h30m` or `90s`. */
export function parseDuration(text: string): number | undefined {
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d|w|y)/g;
  let total = 0;
  let consumed = 0;
  for (const m of text.matchAll(re)) {
    if (m.index !== consumed) return undefined;
    total += Number(m[1]) * (UNIT_MS[m[2] as string] as number);
    consumed += m[0].length;
  }
  return consumed === text.length && consumed > 0 ? total : undefined;
}

/** The query text with string literals blanked, so durations inside label values don't count. */
export function stripStrings(q: string): string {
  let out = "";
  let quote: string | undefined;
  for (let i = 0; i < q.length; i++) {
    const c = q[i] as string;
    if (quote) {
      if (c === "\\") {
        out += "  ";
        i++;
        continue;
      }
      if (c === quote) {
        quote = undefined;
        out += c;
      } else out += " ";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    out += c;
  }
  return out;
}

export interface Lookback {
  /** Longest plain range selector `[d]`, ms */
  maxRangeMs: number;
  /** Sum of subquery windows `[d:s]` (they nest, so they add up), ms */
  subqueryMs: number;
  /** Sum of positive offsets (they nest too), ms */
  offsetMs: number;
  /** Conservative bound on how far before the evaluation time the query reads, ms */
  reachMs: number;
}

/** Prometheus' default lookback delta: an instant selector reads up to 5 minutes back. */
export const LOOKBACK_DELTA_MS = 5 * 60_000;

export type GuardResult = { ok: true; lookback: Lookback } | { ok: false; reason: string };

/**
 * Upper bound on look-back: Σ subquery windows + max(longest range, lookback
 * delta) + Σ positive offsets. Sibling subqueries or offsets are counted as if
 * nested, so the bound can be loose but never short.
 */
export function analyzeLookback(promql: string): GuardResult {
  const q = stripStrings(promql);
  if (/@/.test(q)) return { ok: false, reason: "the @ modifier is not allowed" };
  let maxRangeMs = 0;
  let subqueryMs = 0;
  for (const m of q.matchAll(/\[\s*([^\]:\s]+)\s*(:\s*([^\]\s]*)\s*)?\]/g)) {
    const d = parseDuration(m[1] as string);
    if (d === undefined) return { ok: false, reason: `cannot read the range [${m[1]}]` };
    if (m[2] !== undefined) subqueryMs += d;
    else maxRangeMs = Math.max(maxRangeMs, d);
  }
  let offsetMs = 0;
  for (const m of q.matchAll(/\boffset\s+(-?)\s*([0-9][0-9a-z.]*)/gi)) {
    const d = parseDuration(m[2] as string);
    if (d === undefined) return { ok: false, reason: `cannot read the offset ${m[2]}` };
    if (m[1] !== "-") offsetMs += d;
  }
  const reachMs = subqueryMs + Math.max(maxRangeMs, LOOKBACK_DELTA_MS) + offsetMs;
  return { ok: true, lookback: { maxRangeMs, subqueryMs, offsetMs, reachMs } };
}

/**
 * Reject a query whose earliest read falls before `visibleFrom`.
 * `evalStart` is the instant query time or the range query start.
 */
export function guardQuery(promql: string, evalStart: number, visibleFrom: number): GuardResult {
  const a = analyzeLookback(promql);
  if (!a.ok) return a;
  const reach = a.lookback.reachMs;
  if (evalStart - reach < visibleFrom) {
    const mins = Math.ceil((visibleFrom - (evalStart - reach)) / 60_000);
    return { ok: false, reason: `the query reads ${mins} min before the earliest visible data; use a later time or a shorter range/offset` };
  }
  return a;
}
