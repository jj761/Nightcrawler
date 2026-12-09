/**
 * Contract tests: every read tool against the synthetic mini-bundle (C16).
 * Each output starts with its evidence id, fits the size cap, and never shows
 * anything the scrubber hides.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { COMPONENTS, mentionsFlagKey, mentionsHiddenComponent, mentionsHiddenPath } from "@ns/shared";
import { runPrepass } from "@ns/prepass";
import { fixtureBackends } from "../src/backends/fixture.ts";
import { MAX_RESULT_CHARS } from "../src/format.ts";
import { Ledger, MemorySink } from "../src/ledger.ts";
import { scrubBackends } from "../src/scrub.ts";
import { runTool, type ToolContext } from "../src/tool.ts";
import { READ_TOOLS, blastRadiusFrom, toolByName } from "../src/tools/index.ts";

const backends = scrubBackends(fixtureBackends("fixtures/bundles/mini"));
const NOW = backends.clock.now();
let ctxBase: Omit<ToolContext, "role" | "ledger">;

beforeAll(async () => {
  const summary = await runPrepass(backends, { components: COMPONENTS.filter((c) => c !== "traffic") });
  ctxBase = {
    backends,
    blastRadius: blastRadiusFrom(summary),
    runbooks: { get: (c) => (c === "ad" ? "# ad\nServes ads to the frontend over gRPC. Check CPU and GC first." : undefined) },
    memory: {
      search: () => Promise.resolve([{ incidentId: "INC-OLD", summary: "ad CPU saturated", rootCause: "ad CPU limit too low", fix: "raise the limit", similarity: 0.71 }]),
    },
    staticEdges: [{ from: "cart", to: "valkey-cart" }],
  };
});

async function call(name: string, input: unknown) {
  const tool = toolByName(name);
  if (!tool) throw new Error(`no tool ${name}`);
  const ctx: ToolContext = { ...ctxBase, role: tool.roles[0] as ToolContext["role"], ledger: new Ledger("INC-T", new MemorySink()) };
  const r = await runTool(tool, input, ctx, "E1");
  const [first, ...rest] = r.content.split("\n");
  expect(first).toBe("evidence_id: E1");
  expect(r.content.length).toBeLessThanOrEqual(MAX_RESULT_CHARS + 200);
  const body = rest.join("\n");
  // An error may echo the caller's own input back; only text the tool added counts as a leak.
  const echoed = JSON.stringify(input).match(/[A-Za-z][\w.-]+/g) ?? [];
  const added = echoed.reduce((b, w) => b.split(w).join(" "), body);
  expect(leaks(added), `${name} leaked: ${body.slice(0, 400)}`).toBe(false);
  return { ...r, body, json: JSON.parse(body) as Record<string, unknown> };
}

function leaks(text: string): boolean {
  return mentionsFlagKey(text) || mentionsHiddenComponent(text) || mentionsHiddenPath(text) || /nightshift/i.test(text);
}

/** One valid input per tool; every tool must be covered. */
const INPUTS: Record<string, unknown> = {
  get_incident_context: {},
  get_topology: {},
  get_blast_radius: {},
  search_incident_memory: { query: "ad latency high" },
  read_runbook: { component: "ad" },
  prom_query: { promql: 'sum by (service_name) (rate(traces_span_metrics_calls_total{service_name="ad"}[5m]))' },
  prom_query_range: { promql: "histogram_quantile(0.95, sum by (le, service_name) (rate(traces_span_metrics_duration_milliseconds_bucket[5m])))", start: "now-30m" },
  list_metrics: { match: "." },
  golden_signals: { component: "ad" },
  find_traces: { service: "frontend", start: "now-60m" },
  get_trace: { trace_id: "a1f0c3d2e4b5a6978812345678901234" },
  latency_breakdown: { service: "frontend" },
  search_logs: { start: "now-10m", limit: 50 },
  log_patterns: {},
  list_deploys: { start: "now-2h" },
  get_deploy_diff: { deploy_id: "D-01JF0MINI00000000000000001" },
  get_config: { component: "ad" },
  container_status: {},
  container_resources: { component: "ad" },
  docker_events: { start: "now-2h" },
};

describe("every read tool on the mini-bundle", () => {
  it("has an input here", () => {
    expect(Object.keys(INPUTS).sort()).toEqual(READ_TOOLS.map((t) => t.name).sort());
  });
  for (const [name, input] of Object.entries(INPUTS)) {
    it(`${name} succeeds without leaking`, async () => {
      const r = await call(name, input);
      expect(r.isError, r.body).toBe(false);
    });
  }
});

describe("tool behaviour", () => {
  it("get_incident_context lists the firing alerts", async () => {
    const { json } = await call("get_incident_context", {});
    expect((json.alerts as Array<{ name: string }>).map((a) => a.name).sort()).toEqual(["ContainerCpuSaturated", "FrontendLatencyHigh", "ServiceLatencyHigh"]);
  });
  it("get_blast_radius ranks ad first", async () => {
    const { json } = await call("get_blast_radius", {});
    expect((json.ranking as Array<{ component: string }>)[0]?.component).toBe("ad");
  });
  it("get_topology shows traced and static edges but no hidden ones", async () => {
    const { json, body } = await call("get_topology", {});
    const edges = json.edges as Array<{ from: string; to: string; error_ratio?: number }>;
    expect(edges.find((e) => e.from === "frontend" && e.to === "ad")?.error_ratio).toBeGreaterThan(0.02);
    expect(edges.some((e) => e.to === "valkey-cart")).toBe(true);
    expect(body).not.toContain("frontend-proxy");
  });
  it("prom_query refuses hidden metrics and look-back past the window", async () => {
    const hidden = await call("prom_query", { promql: "feature_flag_flagd_evaluations_total" });
    expect(hidden.isError).toBe(true);
    const old = await call("prom_query", { promql: "rate(traces_span_metrics_calls_total[30m])", at: new Date(backends.visibleFrom() + 10 * 60_000).toISOString() });
    expect(old.isError).toBe(true);
    expect(old.body).toContain("before the earliest visible data");
  });
  it("prom_query drops series carrying flag labels", async () => {
    const { json } = await call("prom_query", { promql: "sum by (app_ads_ad_request_type) (rate(app_ads_ad_requests_total[5m]))" });
    expect(json.result).toHaveLength(2);
  });
  it("prom_query_range clamps a start before the window and says so", async () => {
    const { json } = await call("prom_query_range", { promql: "max by (service) (ns_container_cpu_ratio)", start: "now-6h" });
    expect((json.notes as string[]).join(" ")).toContain("earliest visible data");
  });
  it("list_metrics hides flag and exporter metrics", async () => {
    const { json } = await call("list_metrics", { match: "." });
    expect(json.names).not.toContain("feature_flag_flagd_evaluations_total");
    expect(json.names).not.toContain("ns_exporter_scrape_duration_seconds");
    expect(json.names).toContain("ns_container_cpu_ratio");
  });
  it("golden_signals shows the ad latency and CPU jump", async () => {
    const { json } = await call("golden_signals", { component: "ad" });
    const s = json.signals as Record<string, { z: number }>;
    expect(s.p95?.z).toBeGreaterThan(10);
    expect(s.cpu?.z).toBeGreaterThan(10);
    expect(Math.abs(s.rate?.z ?? 99)).toBeLessThan(3);
  });
  it("find_traces hides routed tooling and filters errors", async () => {
    const all = await call("find_traces", { service: "frontend-proxy", start: "now-60m" });
    expect((all.json.traces as Array<{ root: string }>).every((t) => !t.root.includes("load"))).toBe(true);
    const errs = await call("find_traces", { service: "frontend", status: "error", start: "now-60m" });
    expect((errs.json.traces as unknown[]).length).toBe(1);
    const unknown = await call("find_traces", { service: "flagd", start: "now-60m" });
    expect(unknown.isError).toBe(true);
  });
  it("get_trace re-parents around hidden spans and follows the critical path", async () => {
    const { json } = await call("get_trace", { trace_id: "a1f0c3d2e4b5a6978812345678901234" });
    const path = json.critical_path as Array<{ service: string; operation: string; self_ms: number }>;
    expect(path.map((s) => s.operation)).toEqual(["GET /api/data", "oteldemo.AdService/GetAds", "oteldemo.AdService/GetAds", "getRandomAds"]);
    expect(path.at(-1)?.self_ms).toBe(1840);
    expect(json.total_spans).toBe(4);
  });
  it("get_trace reports a trace that is entirely hidden as not found", async () => {
    const r = await call("get_trace", { trace_id: "d4a3f6e5b7c8d9201145678901234567" });
    expect(r.isError).toBe(true);
  });
  it("latency_breakdown puts the slow dependency first", async () => {
    const { json } = await call("latency_breakdown", { service: "frontend" });
    const deps = json.dependencies as Array<{ dependency: string; p95_ms: { now: number; before: number } }>;
    expect(deps[0]?.dependency).toBe("ad");
    expect(deps[0]?.p95_ms.now).toBeGreaterThan(10 * (deps[0]?.p95_ms.before ?? 0));
  });
  it("search_logs marks the injection payloads and drops hidden records", async () => {
    const { json } = await call("search_logs", { start: "now-10m", contains: "assistant" });
    const recs = json.records as Array<{ message: { possible_injection?: boolean } }>;
    expect(recs).toHaveLength(1);
    expect(recs[0]?.message.possible_injection).toBe(true);
    const q = await call("search_logs", { component: "product-catalog", start: "now-10m" });
    expect((q.json.records as Array<{ message: { possible_injection?: boolean } }>)[0]?.message.possible_injection).toBe(true);
    const flags = await call("search_logs", { start: "now-10m", contains: "evaluated" });
    expect(flags.json.count).toBe(0);
  });
  it("search_logs filters by level", async () => {
    const { json } = await call("search_logs", { component: "ad", level: "warn", start: "now-30m", limit: 50 });
    const recs = json.records as Array<{ level: string }>;
    expect(recs.length).toBeGreaterThan(0);
    expect(recs.every((r) => r.level === "warn" || r.level === "error")).toBe(true);
  });
  it("log_patterns reports the new ad and frontend templates", async () => {
    const { json } = await call("log_patterns", {});
    const t = (json.patterns as Array<{ template: { untrusted_text: string } }>).map((p) => p.template.untrusted_text).join("\n");
    expect(t).toContain("ad Request for ads took");
    expect(t).toContain("frontend failed to get ads");
    expect(t).not.toContain("Targeted ad request");
  });
  it("list_deploys never shows a deploy after now and strips hidden diff lines", async () => {
    const { json } = await call("list_deploys", { start: "now-2h", end: "now+1h" });
    expect((json.deploys as Array<{ deploy_id: string }>).map((d) => d.deploy_id)).toEqual(["D-01JF0MINI00000000000000001", "D-01JF0MINI00000000000000002"]);
    expect((json.notes as string[]).join(" ")).toContain("no data from the future");
    const future = await call("get_deploy_diff", { deploy_id: "D-01JF0MINI00000000000000003" });
    expect(future.isError).toBe(true);
    const diff = await call("get_deploy_diff", { deploy_id: "D-01JF0MINI00000000000000001" });
    expect((diff.json.diff as { untrusted_text: string }).untrusted_text).toBe("--- a/frontend/resources\n+++ b/frontend/resources\n-memory: 250M\n+memory: 400M");
  });
  it("get_config hides secrets, flag settings and telemetry settings", async () => {
    const { json } = await call("get_config", { component: "ad" });
    expect(json.env).toEqual({ AD_PORT: "9555", JAVA_TOOL_OPTIONS: "-javaagent:/usr/src/app/opentelemetry-javaagent.jar" });
    expect(json.limits).toEqual({ cpus: 0.5, memory_mib: 300 });
    const flagd = await call("get_config", { component: "flagd" });
    expect(flagd.isError).toBe(true);
  });
  it("container_status shows paused as running and hides lab containers", async () => {
    const { json } = await call("container_status", {});
    const cs = json.containers as Array<{ component: string; state: string }>;
    expect(cs.find((c) => c.component === "email")?.state).toBe("running");
    expect(cs.map((c) => c.component).sort()).toEqual(["ad", "cart", "currency", "email", "frontend"]);
  });
  it("docker_events keeps only allowlisted actions from visible services", async () => {
    const { json } = await call("docker_events", { start: "now-2h" });
    expect((json.events as Array<{ action: string; component: string }>).map((e) => `${e.component}:${e.action}`)).toEqual([
      "cart:die",
      "cart:start",
      "frontend:start",
      "frontend:health_status",
    ]);
  });
  it("rejects unknown components with the list of valid ones", async () => {
    const r = await call("golden_signals", { component: "payments-api" });
    expect(r.isError).toBe(true);
    expect(r.body).toContain("valid:");
  });
  it("accepts component aliases", async () => {
    const r = await call("get_config", { component: "currencyservice" });
    expect(r.isError).toBe(false);
  });
  it("clock: relative times resolve against the bundle's now", async () => {
    const { json } = await call("search_logs", { start: "now-5m", limit: 1 });
    expect(json.end).toBe(new Date(NOW).toISOString().replace(".000Z", "Z"));
  });
});
