import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { cusumOnset, mad, median, robustZ, theilSenPerMin } from "../src/stats.ts";

const MIN = 60_000;

describe("median / mad", () => {
  it("handles odd, even and empty samples", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(Number.isNaN(median([]))).toBe(true);
  });
  it("ignores non-finite values", () => {
    expect(median([1, NaN, 3, Infinity])).toBe(2);
    expect(mad([1, 2, 3, 4, 100])).toBe(1);
  });
});

describe("robustZ", () => {
  it("is ~0 for a value at the baseline median", () => {
    expect(robustZ(10, [9, 10, 11, 10, 10])).toBeCloseTo(0);
  });
  it("is finite on a perfectly flat baseline", () => {
    const z = robustZ(1, [0, 0, 0, 0]);
    expect(Number.isFinite(z)).toBe(true);
    expect(z).toBeGreaterThan(1000);
  });
  it("uses the floor to keep tiny absolute changes small", () => {
    expect(robustZ(0.001, [0, 0, 0], 0.01)).toBeLessThan(0.2);
    expect(robustZ(0.05, [0, 0, 0], 0.01)).toBeGreaterThan(4);
  });
  it("is robust to a single outlier in the baseline", () => {
    const base = [10, 11, 9, 10, 12, 8, 10, 11, 9, 10];
    const clean = robustZ(20, base);
    const dirty = robustZ(20, [500, ...base.slice(1)]);
    expect(dirty).toBeCloseTo(clean, 6);
  });
  it("returns 0 without a baseline or a finite current value", () => {
    expect(robustZ(5, [])).toBe(0);
    expect(robustZ(NaN, [1, 2])).toBe(0);
  });
  it("is sign-symmetric around the median", () => {
    fc.assert(
      fc.property(fc.array(fc.double({ min: -1e3, max: 1e3, noNaN: true }), { minLength: 1, maxLength: 30 }), fc.double({ min: 0, max: 1e3, noNaN: true }), (base, d) => {
        const m = median(base);
        expect(robustZ(m + d, base)).toBeCloseTo(-robustZ(m - d, base), 6);
      }),
    );
  });
});

describe("cusumOnset", () => {
  const t0 = Date.UTC(2026, 11, 1, 12);
  const series = (values: number[]) => values.map((v, i) => [t0 + i * MIN, v] as [number, number]);
  const baseline = [10, 11, 9, 10, 10, 11, 9, 10];

  it("finds the step change", () => {
    const pts = series([10, 11, 9, 10, 10, 30, 31, 29, 30, 32]);
    expect(cusumOnset(pts, baseline)).toBe(t0 + 5 * MIN);
  });
  it("finds a downward change only when asked", () => {
    const pts = series([10, 10, 10, 2, 1, 2, 1, 1]);
    expect(cusumOnset(pts, baseline)).toBeUndefined();
    expect(cusumOnset(pts, baseline, { direction: "down" })).toBe(t0 + 3 * MIN);
  });
  it("returns undefined for noise around the baseline", () => {
    expect(cusumOnset(series([10, 11, 9, 10, 11, 9, 10, 10]), baseline)).toBeUndefined();
  });
});

describe("theilSenPerMin", () => {
  it("recovers a linear slope despite an outlier", () => {
    const pts = Array.from({ length: 20 }, (_, i) => [i * MIN, 2 * i + (i === 7 ? 500 : 0)] as [number, number]);
    expect(theilSenPerMin(pts)).toBeCloseTo(2, 5);
  });
});
