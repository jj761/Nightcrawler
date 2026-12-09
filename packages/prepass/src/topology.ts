/**
 * Service topology: call edges from the collector's service graph (D-055)
 * with rates and error ratios, plus static datastore edges from
 * knowledge/services.yaml.
 */
import type { MetricsBackend } from "@ns/shared";

export interface Edge {
  from: string;
  to: string;
  /** requests per second over the window; undefined for static edges with no traffic data */
  rate?: number;
  errorRatio?: number;
  source: "traces" | "static";
}

export const SERVICE_GRAPH_REQUESTS = "traces_service_graph_request_total";
export const SERVICE_GRAPH_FAILED = "traces_service_graph_request_failed_total";

export async function computeTopology(
  metrics: MetricsBackend,
  at: number,
  windowMin: number,
  staticEdges: ReadonlyArray<{ from: string; to: string }> = [],
): Promise<Edge[]> {
  const w = `${Math.max(1, Math.round(windowMin))}m`;
  const [req, failed] = await Promise.all([
    metrics.instant(`sum by (client, server) (rate(${SERVICE_GRAPH_REQUESTS}[${w}]))`, at),
    metrics.instant(`sum by (client, server) (rate(${SERVICE_GRAPH_FAILED}[${w}]))`, at),
  ]);
  const key = (c?: string, s?: string) => `${c}→${s}`;
  const fail = new Map(failed.map((f) => [key(f.labels.client, f.labels.server), f.v]));
  const edges = new Map<string, Edge>();
  for (const r of req) {
    const from = r.labels.client;
    const to = r.labels.server;
    if (!from || !to || from === to) continue;
    const errorRatio = r.v > 0 ? (fail.get(key(from, to)) ?? 0) / r.v : 0;
    edges.set(key(from, to), { from, to, rate: r.v, errorRatio, source: "traces" });
  }
  for (const s of staticEdges) {
    if (!edges.has(key(s.from, s.to))) edges.set(key(s.from, s.to), { from: s.from, to: s.to, source: "static" });
  }
  return [...edges.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}
