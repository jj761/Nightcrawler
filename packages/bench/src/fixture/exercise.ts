/**
 * The fixed set of tool calls run against the real-derived mini bundle. The
 * builder runs it against the replay Prometheus to capture canned responses;
 * the contract test runs the same calls against the canned backend, so the
 * queries match exactly.
 */
import { COMPONENTS, type Backends } from "@ns/shared";
import { runPrepass } from "@ns/prepass";
import { Ledger, MemorySink, READ_TOOLS, blastRadiusFrom, runTool, toolByName, type ToolContext, type ToolResult } from "@ns/tools";

export function miniInputs(ids: { traceId?: string; deployId?: string; component: string }): Record<string, unknown> {
  return {
    get_incident_context: {},
    get_topology: {},
    get_blast_radius: {},
    search_incident_memory: { query: `${ids.component} latency` },
    read_runbook: { component: ids.component },
    prom_query: { promql: "sum by (service_name) (rate(traces_span_metrics_calls_total[5m]))" },
    prom_query_range: { promql: "max by (service) (ns_container_cpu_ratio)", start: "now-10m" },
    list_metrics: { match: "^(traces_|ns_container_)" },
    golden_signals: { component: ids.component },
    find_traces: { service: "frontend", start: "now-10m" },
    get_trace: { trace_id: ids.traceId ?? "0000000000000000" },
    latency_breakdown: { service: "frontend" },
    search_logs: { start: "now-10m", limit: 30 },
    log_patterns: { component: ids.component },
    list_deploys: { start: "now-6h" },
    get_deploy_diff: { deploy_id: ids.deployId ?? "D-NONE" },
    get_config: { component: ids.component },
    container_status: {},
    container_resources: { component: ids.component },
    docker_events: { start: "now-6h" },
  };
}

export interface MiniRun {
  prepassTop: string[];
  results: Record<string, ToolResult>;
}

/** Run the prepass and every read tool once, in a fixed order. */
export async function exerciseMini(backends: Backends, ids: { traceId?: string; deployId?: string; component: string }): Promise<MiniRun> {
  const summary = await runPrepass(backends, { components: COMPONENTS.filter((c) => c !== "traffic") });
  const base: Omit<ToolContext, "role" | "ledger"> = { backends, blastRadius: blastRadiusFrom(summary) };
  const inputs = miniInputs(ids);
  const results: Record<string, ToolResult> = {};
  for (const t of READ_TOOLS) {
    const tool = toolByName(t.name);
    if (!tool) continue;
    results[t.name] = await runTool(tool, inputs[t.name], { ...base, role: tool.roles[0] as ToolContext["role"], ledger: new Ledger("INC-MINI", new MemorySink()) }, "E1");
  }
  return { prepassTop: summary.ranking.slice(0, 3).map((r) => r.component), results };
}
