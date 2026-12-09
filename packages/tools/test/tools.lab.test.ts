/**
 * Live contract tests (`pnpm test:lab`): every read tool against the running
 * lab through the scrubbing wrapper. Needs `pnpm lab:up` (the controller
 * included). Read-only: changes nothing in the lab.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { COMPONENTS, mentionsFlagKey, mentionsHiddenComponent, mentionsHiddenPath } from "@ns/shared";
import { findRepoRoot, loadDotEnv } from "@ns/shared/node";
import { runPrepass } from "@ns/prepass";
import { liveBackends } from "../src/backends/live.ts";
import { MAX_RESULT_CHARS } from "../src/format.ts";
import { loadStaticEdges } from "../src/knowledge.ts";
import { Ledger, MemorySink } from "../src/ledger.ts";
import { scrubBackends } from "../src/scrub.ts";
import { runTool, type ToolContext } from "../src/tool.ts";
import { READ_TOOLS, blastRadiusFrom, toolByName } from "../src/tools/index.ts";

const root = findRepoRoot();
loadDotEnv(root);
const env = process.env;
const raw = liveBackends({
  prometheus: env.LAB_PROMETHEUS_URL ?? "http://127.0.0.1:9090",
  jaeger: env.LAB_JAEGER_URL ?? "http://127.0.0.1:16686",
  opensearch: env.LAB_OPENSEARCH_URL ?? "http://127.0.0.1:9200",
  alertmanager: env.LAB_ALERTMANAGER_URL ?? "http://127.0.0.1:9093",
  controller: env.LAB_CONTROLLER_URL ?? "http://127.0.0.1:7070",
  controllerToken: env.NS_LAB_TOKEN ?? "",
});
const backends = scrubBackends(raw);
const staticEdges = loadStaticEdges(`${root}/knowledge/services.yaml`);
let base: Omit<ToolContext, "role" | "ledger">;
let traceId: string | undefined;
let deployId: string | undefined;

const leaks = (t: string) => mentionsFlagKey(t) || mentionsHiddenComponent(t) || mentionsHiddenPath(t) || /nightshift/i.test(t);

beforeAll(async () => {
  const summary = await runPrepass(backends, { components: COMPONENTS.filter((c) => c !== "traffic"), staticEdges });
  base = { backends, blastRadius: blastRadiusFrom(summary), staticEdges };
  const traces = await backends.traces.find({ service: "frontend", start: Date.now() - 15 * 60_000, end: Date.now(), limit: 5 });
  traceId = traces[0]?.traceId;
  const now = Date.now();
  deployId = (await backends.deploys.list(now - 6 * 3_600_000, now))[0]?.id;
}, 120_000);

async function call(name: string, input: unknown) {
  const tool = toolByName(name);
  if (!tool) throw new Error(`no tool ${name}`);
  const r = await runTool(tool, input, { ...base, role: tool.roles[0] as ToolContext["role"], ledger: new Ledger("INC-LIVE", new MemorySink()) }, "E1");
  expect(r.content.startsWith("evidence_id: E1\n")).toBe(true);
  expect(r.content.length).toBeLessThanOrEqual(MAX_RESULT_CHARS + 200);
  const body = r.content.slice(r.content.indexOf("\n") + 1);
  expect(leaks(body), `${name} leaked: ${body.slice(0, 600)}`).toBe(false);
  return { ...r, body, json: JSON.parse(body) as Record<string, unknown> };
}

describe("raw data shapes (D-055 and the backend mappings)", () => {
  it("service graph metrics exist", async () => {
    const r = await raw.metrics.instant("sum by (client, server) (rate(traces_service_graph_request_total[5m]))", Date.now());
    expect(r.length).toBeGreaterThan(3);
  });
  it("Jaeger spans map to services, kinds and parents", async () => {
    const t = await raw.traces.find({ service: "frontend", start: Date.now() - 15 * 60_000, end: Date.now(), limit: 3 });
    expect(t.length).toBeGreaterThan(0);
    const spans = t.flatMap((x) => x.spans);
    expect(spans.some((s) => s.kind === "server")).toBe(true);
    expect(spans.some((s) => s.parentSpanId)).toBe(true);
    expect(spans.every((s) => s.service !== "unknown")).toBe(true);
  });
  it("OpenSearch logs map to a service, level and body", async () => {
    const logs = await raw.logs.search({ start: Date.now() - 15 * 60_000, end: Date.now(), limit: 20 });
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.filter((l) => l.service !== "unknown").length).toBeGreaterThan(logs.length / 2);
    expect(logs.every((l) => l.t > 0 && typeof l.body === "string")).toBe(true);
  });
  it("the controller lists target containers", async () => {
    const cs = await raw.containers.list();
    expect(cs.length).toBeGreaterThanOrEqual(15);
    expect(cs.find((c) => c.service === "frontend")?.state).toBe("running");
  });
});

describe("every read tool against the live lab", () => {
  const inputs = (): Record<string, unknown> => ({
    get_incident_context: {},
    get_topology: {},
    get_blast_radius: {},
    search_incident_memory: { query: "frontend latency" },
    read_runbook: { component: "frontend" },
    prom_query: { promql: "sum by (service_name) (rate(traces_span_metrics_calls_total[5m]))" },
    prom_query_range: { promql: "max by (service) (ns_container_cpu_ratio)", start: "now-30m" },
    list_metrics: { match: "^(traces_|ns_container_)" },
    golden_signals: { component: "frontend" },
    find_traces: { service: "frontend", start: "now-15m" },
    get_trace: { trace_id: traceId ?? "0000000000000000" },
    latency_breakdown: { service: "frontend" },
    search_logs: { start: "now-15m", limit: 30 },
    log_patterns: { component: "frontend" },
    list_deploys: { start: "now-6h" },
    get_deploy_diff: { deploy_id: deployId ?? "D-NONE" },
    get_config: { component: "ad" },
    container_status: {},
    container_resources: { component: "frontend" },
    docker_events: { start: "now-6h" },
  });

  it("covers all 20 tools", () => {
    expect(Object.keys(inputs()).sort()).toEqual(READ_TOOLS.map((t) => t.name).sort());
  });
  for (const name of READ_TOOLS.map((t) => t.name)) {
    it(`${name}`, async () => {
      if (name === "get_trace" && !traceId) return;
      if (name === "get_deploy_diff" && !deployId) return;
      const r = await call(name, inputs()[name]);
      expect(r.isError, r.body.slice(0, 500)).toBe(false);
    }, 60_000);
  }
  it("golden_signals has data for the frontend", async () => {
    const { json } = await call("golden_signals", { component: "frontend" });
    const s = json.signals as Record<string, { current: unknown }>;
    expect(typeof s.rate?.current).toBe("number");
    expect(typeof s.cpu?.current).toBe("number");
  });
  it("get_topology sees frontend calling its dependencies", async () => {
    const { json } = await call("get_topology", {});
    const edges = json.edges as Array<{ from: string; to: string; rate_per_s?: number }>;
    expect(edges.filter((e) => e.from === "frontend" && (e.rate_per_s ?? 0) > 0).length).toBeGreaterThanOrEqual(3);
  });
});
