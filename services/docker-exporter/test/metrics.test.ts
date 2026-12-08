import { describe, expect, it } from "vitest";
import { aggregate, cpuRatio, limitCpus, memoryLimit, memoryUsage, renderMetrics } from "../src/metrics.ts";

describe("limitCpus", () => {
  it("prefers NanoCpus, then quota/period, then host CPUs", () => {
    expect(limitCpus({ NanoCpus: 500_000_000 }, 8)).toBe(0.5);
    expect(limitCpus({ CpuQuota: 150_000, CpuPeriod: 100_000 }, 8)).toBe(1.5);
    expect(limitCpus({}, 8)).toBe(8);
    expect(limitCpus({ NanoCpus: 0, CpuQuota: -1 }, 6)).toBe(6);
  });
});

describe("cpuRatio", () => {
  const prev = { total: 1_000_000_000, system: 100_000_000_000, onlineCpus: 4 };

  it("is CPUs used divided by the limit", () => {
    // container used 0.5s of CPU while the 4 host CPUs together advanced 4s (1s wall): 0.5 CPU
    const cur = { total: 1_500_000_000, system: 104_000_000_000, onlineCpus: 4 };
    expect(cpuRatio(prev, cur, 1)).toBeCloseTo(0.5);
    expect(cpuRatio(prev, cur, 0.5)).toBeCloseTo(1.0);
    expect(cpuRatio(prev, cur, 4)).toBeCloseTo(0.125);
  });

  it("is undefined without a previous sample, on a counter reset, or with no elapsed time", () => {
    const cur = { total: 2e9, system: 2e11, onlineCpus: 4 };
    expect(cpuRatio(undefined, cur, 1)).toBeUndefined();
    expect(cpuRatio(prev, { ...cur, total: 1 }, 1)).toBeUndefined();
    expect(cpuRatio(prev, { ...prev }, 1)).toBeUndefined();
  });

  it("is ≈0 for a paused container", () => {
    const cur = { total: prev.total, system: prev.system + 4e9, onlineCpus: 4 };
    expect(cpuRatio(prev, cur, 1)).toBe(0);
  });
});

describe("memory", () => {
  it("subtracts inactive file cache (cgroup v2 and v1)", () => {
    expect(memoryUsage({ usage: 1000, stats: { inactive_file: 300 } })).toBe(700);
    expect(memoryUsage({ usage: 1000, stats: { total_inactive_file: 100 } })).toBe(900);
    expect(memoryUsage({ usage: 1000 })).toBe(1000);
    expect(memoryUsage({})).toBe(0);
  });

  it("uses the configured limit, else the reported one", () => {
    expect(memoryLimit({ Memory: 512 }, { limit: 9999 })).toBe(512);
    expect(memoryLimit({ Memory: 0 }, { limit: 9999 })).toBe(9999);
  });
});

describe("aggregate", () => {
  it("reports paused as up and drops resource values for stopped containers", () => {
    const snaps = aggregate(
      [
        { service: "cart", state: "paused", cpuRatio: 0, memoryBytes: 10, memoryLimitBytes: 100 },
        { service: "ad", state: "exited", cpuRatio: 0.3, memoryBytes: 10 },
      ],
      new Map([["ad", 2]]),
      new Map(),
    );
    expect(snaps).toEqual([
      { service: "ad", up: 0, restarts: 2, ooms: 0 },
      { service: "cart", up: 1, cpuRatio: 0, memoryBytes: 10, memoryLimitBytes: 100, restarts: 0, ooms: 0 },
    ]);
  });

  it("leaves out never-started (created) containers instead of reporting them down", () => {
    const snaps = aggregate(
      [
        { service: "checkout", state: "created" },
        { service: "cart", state: "exited" },
      ],
      new Map(),
      new Map(),
    );
    expect(snaps.map((s) => [s.service, s.up])).toEqual([["cart", 0]]);
  });

  it("keeps one series per service during a recreate, preferring the running container", () => {
    const snaps = aggregate(
      [
        { service: "currency", state: "exited" },
        { service: "currency", state: "running", memoryBytes: 5 },
        { service: "currency", state: "created" },
      ],
      new Map(),
      new Map(),
    );
    expect(snaps).toHaveLength(1);
    expect(snaps[0]?.up).toBe(1);
  });
});

describe("renderMetrics", () => {
  it("renders valid exposition text with HELP/TYPE and escaped labels", () => {
    const text = renderMetrics(
      [{ service: 'we"ird', up: 1, cpuRatio: 0.25, memoryBytes: 1, memoryLimitBytes: 2, restarts: 3, ooms: 0 }],
      7,
    );
    expect(text).toContain("# TYPE ns_container_up gauge");
    expect(text).toContain("# TYPE ns_container_restarts_total counter");
    expect(text).toContain('ns_container_up{service="we\\"ird"} 1');
    expect(text).toContain('ns_container_cpu_ratio{service="we\\"ird"} 0.250000');
    expect(text).toContain("ns_exporter_errors_total 7");
    expect(text.endsWith("\n")).toBe(true);
    for (const line of text.trim().split("\n")) {
      expect(line).toMatch(/^(# (HELP|TYPE) \S+ .+|[a-z_]+(\{service="(?:[^"\\]|\\.)*"\})? -?[\d.]+)$/);
    }
  });

  it("omits undefined values for a stopped service", () => {
    const text = renderMetrics([{ service: "ad", up: 0, restarts: 0, ooms: 0 }], 0);
    expect(text).toContain('ns_container_up{service="ad"} 0');
    expect(text).not.toContain('ns_container_cpu_ratio{service="ad"}');
  });
});
