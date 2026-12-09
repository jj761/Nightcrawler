import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { LOOKBACK_DELTA_MS, analyzeLookback, guardQuery, parseDuration, stripStrings } from "../src/promql-guard.ts";

const MIN = 60_000;
const VISIBLE = Date.UTC(2026, 11, 1, 10);

describe("parseDuration", () => {
  it("reads simple and compound durations", () => {
    expect(parseDuration("5m")).toBe(5 * MIN);
    expect(parseDuration("1h30m")).toBe(90 * MIN);
    expect(parseDuration("250ms")).toBe(250);
    expect(parseDuration("2d")).toBe(2 * 24 * 60 * MIN);
  });
  it("rejects what it cannot read", () => {
    for (const bad of ["", "5", "m5", "5x", "5m ", "1h-5m"]) expect(parseDuration(bad)).toBeUndefined();
  });
});

describe("analyzeLookback", () => {
  it("ignores durations inside string literals", () => {
    expect(stripStrings('up{job="a[99d]"}')).toBe('up{job="      "}');
    const a = analyzeLookback('rate(x{path="/a[30d]"}[5m])');
    expect(a.ok && a.lookback.reachMs).toBe(5 * MIN);
  });
  it("counts the lookback delta for plain selectors", () => {
    const a = analyzeLookback("up");
    expect(a.ok && a.lookback.reachMs).toBe(LOOKBACK_DELTA_MS);
  });
  it("adds nested subqueries and offsets", () => {
    const a = analyzeLookback("max_over_time(rate(x[10m])[1h:1m] offset 30m)");
    expect(a.ok && a.lookback).toMatchObject({ maxRangeMs: 10 * MIN, subqueryMs: 60 * MIN, offsetMs: 30 * MIN, reachMs: 100 * MIN });
  });
  it("does not count negative offsets", () => {
    const a = analyzeLookback("rate(x[5m] offset -10m)");
    expect(a.ok && a.lookback.offsetMs).toBe(0);
  });
  it("rejects @ and unreadable ranges", () => {
    expect(analyzeLookback("rate(x[5m] @ 1700000000)").ok).toBe(false);
    expect(analyzeLookback("rate(x[$__interval])").ok).toBe(false);
  });
  it("does not mistake a metric name for an offset", () => {
    const a = analyzeLookback("clock_offset_seconds");
    expect(a.ok && a.lookback.offsetMs).toBe(0);
  });
});

describe("guardQuery", () => {
  it("accepts a query that stays inside the window", () => {
    expect(guardQuery("rate(x[5m])", VISIBLE + 5 * MIN, VISIBLE).ok).toBe(true);
  });
  it("rejects a query that reaches before the window", () => {
    const g = guardQuery("rate(x[10m])", VISIBLE + 5 * MIN, VISIBLE);
    expect(g.ok).toBe(false);
    expect(!g.ok && g.reason).toContain("5 min before");
  });

  const dur = fc.tuple(fc.integer({ min: 1, max: 300 }), fc.constantFrom("s", "m", "h")).map(([n, u]) => ({ text: `${n}${u}`, ms: n * { s: 1000, m: MIN, h: 60 * MIN }[u] }));
  const expr = fc.letrec<{ e: { q: string; reach: number } }>((tie) => ({
    e: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      fc.constant({ q: "up", reach: LOOKBACK_DELTA_MS }),
      dur.map((d) => ({ q: `rate(http_requests_total[${d.text}])`, reach: Math.max(d.ms, LOOKBACK_DELTA_MS) })),
      fc.tuple(tie("e"), dur).map(([inner, d]) => ({ q: `(${inner.q}) offset ${d.text}`, reach: inner.reach + d.ms })),
      fc.tuple(tie("e"), dur).map(([inner, d]) => ({ q: `max_over_time((${inner.q})[${d.text}:1m])`, reach: inner.reach + d.ms })),
      fc.tuple(tie("e"), tie("e")).map(([a, b]) => ({ q: `(${a.q}) + (${b.q})`, reach: Math.max(a.reach, b.reach) })),
    ),
  })).e;

  it("rejects every generated query whose true reach crosses the window start", () => {
    fc.assert(
      fc.property(expr, fc.integer({ min: 0, max: 12 * 60 }), (e, startMin) => {
        const evalStart = VISIBLE + startMin * MIN;
        const crosses = evalStart - e.reach < VISIBLE;
        if (crosses) expect(guardQuery(e.q, evalStart, VISIBLE).ok).toBe(false);
      }),
      { numRuns: 500 },
    );
  });
});
