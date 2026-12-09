import { describe, expect, it } from "vitest";
import type { Backends, InstantSample, MetricsBackend, Series } from "@ns/shared";
import { QUERY_REACH_MS, prepassWindows, runPrepass } from "../src/prepass.ts";
import { computeTopology } from "../src/topology.ts";
import { blastRows, renderPrepass } from "../src/render.ts";
import { goldenQuery, SIGNALS } from "../src/golden.ts";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 1, 12);

describe("prepassWindows", () => {
  it("uses 40–15 min before now live", () => {
    const w = prepassWindows(NOW, NOW - 6 * 60 * MIN);
    expect(w.baseline).toEqual([NOW - 40 * MIN, NOW - 15 * MIN]);
    expect(w.current).toEqual([NOW - 10 * MIN, NOW]);
  });
  it("ends the replay baseline 6 minutes before the alert, never before the visible data", () => {
    const visibleFrom = NOW - 60 * MIN;
    const w = prepassWindows(NOW, visibleFrom, NOW - 12 * MIN);
    expect(w.baseline).toEqual([visibleFrom + QUERY_REACH_MS, NOW - 18 * MIN]);
  });
  it("never starts before the visible data plus the query reach", () => {
    const visibleFrom = NOW - 20 * MIN;
    const w = prepassWindows(NOW, visibleFrom);
    expect(w.baseline[0]).toBeGreaterThanOrEqual(visibleFrom + QUERY_REACH_MS);
    expect(w.baseline[1]).toBeGreaterThanOrEqual(w.baseline[0]);
  });
});

describe("goldenQuery", () => {
  it("scopes every signal to one component when asked", () => {
    for (const s of SIGNALS) expect(goldenQuery(s, { component: "ad" })).toMatch(/(service_name|service)="ad"/);
  });
});

/** Metrics where `bad` steps up on every signal 8 minutes before now. */
function stepMetrics(bad: string, others: string[]): MetricsBackend {
  const value = (svc: string, t: number) => (svc === bad && t >= NOW - 8 * MIN ? 10 : 1) * (1 + 0.01 * Math.sin(t / MIN));
  const labelFor = (q: string) => (q.includes("ns_container") ? "service" : "service_name");
  return {
    instant(q: string, at: number): Promise<InstantSample[]> {
      if (q.includes("traces_service_graph_request_failed_total")) return Promise.resolve([{ labels: { client: "frontend", server: bad }, t: at, v: 0.5 }]);
      if (q.includes("traces_service_graph_request_total")) return Promise.resolve([{ labels: { client: "frontend", server: bad }, t: at, v: 5 }]);
      return Promise.resolve([]);
    },
    range(q: string, start: number, end: number, step: number): Promise<Series[]> {
      return Promise.resolve(
        [bad, ...others].map((svc) => {
          const points: Array<[number, number]> = [];
          for (let t = start; t <= end; t += step * 1000) points.push([t, value(svc, t)]);
          return { labels: { [labelFor(q)]: svc }, points };
        }),
      );
    },
    metricNames: () => Promise.resolve([]),
  };
}

function backendsWith(metrics: MetricsBackend): Backends {
  const none = () => Promise.resolve([]);
  return {
    clock: { now: () => NOW },
    visibleFrom: () => NOW - 6 * 60 * MIN,
    metrics,
    traces: { services: none, operations: none, find: none, get: () => Promise.resolve(undefined) },
    logs: {
      search: none,
      scan: (q) =>
        Promise.resolve(
          q.start >= NOW - 10 * MIN
            ? Array.from({ length: 20 }, (_, i) => ({ t: q.start + i * 1000, service: q.service ?? "?", level: "error", body: `timeout after ${i}ms calling ${q.service}`, attributes: {} }))
            : [],
        ),
    },
    events: { list: none },
    deploys: { list: none, get: () => Promise.resolve(undefined) },
    configs: { get: () => Promise.resolve(undefined) },
    containers: { list: none },
    alerts: { list: none },
  };
}

describe("runPrepass", () => {
  it("ranks the component that stepped up first, with an onset near the step", async () => {
    const s = await runPrepass(backendsWith(stepMetrics("payment", ["cart", "currency", "frontend"])), {
      components: ["payment", "cart", "currency", "frontend", "email"],
    });
    expect(s.ranking[0]?.component).toBe("payment");
    expect(s.ranking[0]?.maxAbsZ).toBeGreaterThan(10);
    expect(Math.abs((s.ranking[0]?.onset ?? 0) - (NOW - 8 * MIN))).toBeLessThanOrEqual(MIN);
    expect(s.ranking.find((r) => r.component === "cart")?.maxAbsZ).toBeLessThan(3);
    expect(s.logPatterns[0]).toMatchObject({ component: "payment" });
    expect(s.topology).toEqual([{ from: "frontend", to: "payment", rate: 5, errorRatio: 0.1, source: "traces" }]);
    const md = renderPrepass(s);
    expect(md).toContain("| 1 | payment |");
    expect(md).toContain("| frontend | payment | 5.00 | 10.0% |");
  });
  it("notes failed queries instead of throwing", async () => {
    const m = stepMetrics("ad", []);
    const broken: MetricsBackend = { ...m, range: () => Promise.reject(new Error("prometheus down")) };
    const s = await runPrepass(backendsWith(broken), { components: ["ad"] });
    expect(s.notes.some((n) => n.includes("prometheus down"))).toBe(true);
    expect(blastRows(s.ranking)).toEqual([]);
  });
});

describe("computeTopology", () => {
  it("merges static edges without duplicating traced ones", async () => {
    const edges = await computeTopology(stepMetrics("ad", []), NOW, 15, [
      { from: "frontend", to: "ad" },
      { from: "cart", to: "valkey-cart" },
    ]);
    expect(edges.map((e) => `${e.from}>${e.to}:${e.source}`)).toEqual(["cart>valkey-cart:static", "frontend>ad:traces"]);
  });
});
