/**
 * Pure helpers for the exporter: CPU and memory math, per-service aggregation
 * and Prometheus text rendering. No I/O here, so it is unit-tested directly.
 */

export interface CpuSample {
  /** cpu_stats.cpu_usage.total_usage (ns) */
  total: number;
  /** cpu_stats.system_cpu_usage (ns, summed over all host CPUs) */
  system: number;
  /** cpu_stats.online_cpus */
  onlineCpus: number;
}

export interface HostConfigLimits {
  NanoCpus?: number;
  CpuQuota?: number;
  CpuPeriod?: number;
  Memory?: number;
}

/** CPUs the container may use: NanoCpus, else quota/period, else every host CPU. */
export function limitCpus(hc: HostConfigLimits, hostCpus: number): number {
  if (hc.NanoCpus && hc.NanoCpus > 0) return hc.NanoCpus / 1e9;
  if (hc.CpuQuota && hc.CpuQuota > 0 && hc.CpuPeriod && hc.CpuPeriod > 0) return hc.CpuQuota / hc.CpuPeriod;
  return hostCpus;
}

/**
 * Fraction of the container's CPU limit used between two samples:
 * (Δcontainer / Δsystem) · online_cpus gives CPUs used; divided by the limit.
 * Returns undefined when the samples can't be compared (first sample, restart).
 */
export function cpuRatio(prev: CpuSample | undefined, cur: CpuSample, limit: number): number | undefined {
  if (!prev) return undefined;
  const dTotal = cur.total - prev.total;
  const dSystem = cur.system - prev.system;
  if (dTotal < 0 || dSystem <= 0 || limit <= 0) return undefined;
  const cpusUsed = (dTotal / dSystem) * (cur.onlineCpus || 1);
  return cpusUsed / limit;
}

export interface MemoryStats {
  usage?: number;
  limit?: number;
  stats?: Record<string, number>;
}

/** Working-set memory as `docker stats` reports it: usage minus inactive file cache. */
export function memoryUsage(m: MemoryStats): number {
  const usage = m.usage ?? 0;
  const s = m.stats ?? {};
  const cache = s.inactive_file ?? s.total_inactive_file ?? 0;
  return Math.max(0, cache < usage ? usage - cache : usage);
}

/** HostConfig.Memory when set, else the limit the stats report (host memory). */
export function memoryLimit(hc: HostConfigLimits, m: MemoryStats): number {
  return hc.Memory && hc.Memory > 0 ? hc.Memory : (m.limit ?? 0);
}

export interface ContainerReading {
  service: string;
  /** Docker state: running, paused, exited, restarting, created, dead … */
  state: string;
  cpuRatio?: number;
  memoryBytes?: number;
  memoryLimitBytes?: number;
}

export interface ServiceSnapshot {
  service: string;
  up: 0 | 1;
  cpuRatio?: number;
  memoryBytes?: number;
  memoryLimitBytes?: number;
  restarts: number;
  ooms: number;
}

/** A paused container counts as up: it simulates a hung process. */
export function isUp(state: string): boolean {
  return state === "running" || state === "paused";
}

/**
 * One snapshot per compose service. During a recreate two containers can share
 * a service for a moment; the one that is up wins, so no duplicate series.
 * A container still in `created` (never started, e.g. waiting on a dependency's
 * healthcheck while the lab boots) is not down: it is left out entirely.
 */
export function aggregate(
  readings: ContainerReading[],
  restarts: ReadonlyMap<string, number>,
  ooms: ReadonlyMap<string, number>,
): ServiceSnapshot[] {
  const best = new Map<string, ContainerReading>();
  for (const r of readings) {
    if (r.state === "created") continue;
    const cur = best.get(r.service);
    if (!cur || (!isUp(cur.state) && isUp(r.state))) best.set(r.service, r);
  }
  return [...best.values()]
    .sort((a, b) => a.service.localeCompare(b.service))
    .map((r) => {
      const snap: ServiceSnapshot = {
        service: r.service,
        up: isUp(r.state) ? 1 : 0,
        restarts: restarts.get(r.service) ?? 0,
        ooms: ooms.get(r.service) ?? 0,
      };
      if (isUp(r.state)) {
        if (r.cpuRatio !== undefined) snap.cpuRatio = r.cpuRatio;
        if (r.memoryBytes !== undefined) snap.memoryBytes = r.memoryBytes;
        if (r.memoryLimitBytes !== undefined) snap.memoryLimitBytes = r.memoryLimitBytes;
      }
      return snap;
    });
}

function escapeLabel(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(6);
}

interface Family {
  name: string;
  help: string;
  type: "gauge" | "counter";
  value: (s: ServiceSnapshot) => number | undefined;
}

const FAMILIES: Family[] = [
  { name: "ns_container_up", help: "1 if the service's container is running (paused counts as running).", type: "gauge", value: (s) => s.up },
  { name: "ns_container_cpu_ratio", help: "CPU used as a fraction of the container's CPU limit.", type: "gauge", value: (s) => s.cpuRatio },
  { name: "ns_container_memory_bytes", help: "Working-set memory in bytes.", type: "gauge", value: (s) => s.memoryBytes },
  { name: "ns_container_memory_limit_bytes", help: "Memory limit in bytes.", type: "gauge", value: (s) => s.memoryLimitBytes },
  { name: "ns_container_restarts_total", help: "Times the service's container was started again.", type: "counter", value: (s) => s.restarts },
  { name: "ns_container_oom_killed_total", help: "OOM kills of the service's container.", type: "counter", value: (s) => s.ooms },
];

/** Prometheus text exposition format 0.0.4. */
export function renderMetrics(snaps: ServiceSnapshot[], scrapeErrors: number): string {
  const lines: string[] = [];
  for (const f of FAMILIES) {
    lines.push(`# HELP ${f.name} ${f.help}`, `# TYPE ${f.name} ${f.type}`);
    for (const s of snaps) {
      const v = f.value(s);
      if (v !== undefined && Number.isFinite(v)) lines.push(`${f.name}{service="${escapeLabel(s.service)}"} ${fmt(v)}`);
    }
  }
  lines.push(
    "# HELP ns_exporter_errors_total Errors talking to the Docker API.",
    "# TYPE ns_exporter_errors_total counter",
    `ns_exporter_errors_total ${scrapeErrors}`,
  );
  return `${lines.join("\n")}\n`;
}
