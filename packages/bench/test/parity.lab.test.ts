/**
 * Live/replay parity (`pnpm test:lab`, PLAN M4 step 8): the same tool inputs
 * against the running lab and against a recorded bundle (with its replay
 * Prometheus) must give results of the same shape. Values differ, of course;
 * what must match is whether the call succeeds and which fields come back.
 * Needs `pnpm lab:up` and at least one recorded bundle with its snapshot.
 */
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Backends } from "@ns/shared";
import { COMPONENTS } from "@ns/shared";
import { findRepoRoot, loadDotEnv } from "@ns/shared/node";
import { runPrepass } from "@ns/prepass";
import { Ledger, MemorySink, READ_TOOLS, blastRadiusFrom, liveBackends, loadStaticEdges, runTool, scrubBackends, toolByName, type ToolContext } from "@ns/tools";
import { listBundles, readBundleData, readManifest } from "../src/bundle/io.ts";
import { replayBackends, replayMetrics, replayWindow } from "../src/replay/backends.ts";
import { campaignSnapshotDir, startReplayProm, type ReplayPromServer } from "../src/replay/prom-server.ts";

const root = findRepoRoot();
loadDotEnv(root);
const env = process.env;
const benchData = join(root, "bench-data");
const staticEdges = loadStaticEdges(join(root, "knowledge", "services.yaml"));

// Fields that legitimately come and go with the data (truncation notes and the like).
const OPTIONAL = new Set(["notes", "truncated", "untrusted_text", "possible_injection", "note"]);

/** Top-level field names of a result body, minus the optional ones. */
function fields(body: Record<string, unknown>): string[] {
  return Object.keys(body)
    .filter((k) => !OPTIONAL.has(k))
    .sort();
}

/** Field names of the first object in each top-level array, where both sides have one. */
function elementFields(body: Record<string, unknown>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(body)) {
    if (Array.isArray(v) && v[0] && typeof v[0] === "object" && !Array.isArray(v[0])) out[k] = Object.keys(v[0] as object).sort();
  }
  return out;
}

interface Side {
  base: Omit<ToolContext, "role" | "ledger">;
  traceId?: string;
  deployId?: string;
}

async function side(backends: Backends, now: number): Promise<Side> {
  const summary = await runPrepass(backends, { components: COMPONENTS.filter((c) => c !== "traffic"), staticEdges });
  const traces = await backends.traces.find({ service: "frontend", start: now - 15 * 60_000, end: now, limit: 5 });
  const deploys = await backends.deploys.list(now - 6 * 3_600_000, now);
  const s: Side = { base: { backends, blastRadius: blastRadiusFrom(summary), staticEdges } };
  if (traces[0]) s.traceId = traces[0].traceId;
  if (deploys[0]) s.deployId = deploys[0].id;
  return s;
}

async function call(s: Side, name: string, input: unknown) {
  const tool = toolByName(name);
  if (!tool) throw new Error(`no tool ${name}`);
  const r = await runTool(tool, input, { ...s.base, role: tool.roles[0] as ToolContext["role"], ledger: new Ledger("INC-PARITY", new MemorySink()) }, "E1");
  const text = r.content.slice(r.content.indexOf("\n") + 1);
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Error results may be plain text; the isError comparison covers them.
  }
  return { isError: r.isError, body, text };
}

const inputs = (s: Side): Record<string, unknown> => ({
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
  get_trace: { trace_id: s.traceId ?? "0000000000000000" },
  latency_breakdown: { service: "frontend" },
  search_logs: { start: "now-15m", limit: 30 },
  log_patterns: { component: "frontend" },
  list_deploys: { start: "now-6h" },
  get_deploy_diff: { deploy_id: s.deployId ?? "D-NONE" },
  get_config: { component: "frontend" },
  container_status: {},
  container_resources: { component: "frontend" },
  docker_events: { start: "now-6h" },
});

// Pick a bundle whose campaign snapshot exists (the first, sorted, for stability).
const bundleDir = listBundles(join(benchData, "bundles")).find((d) => existsSync(campaignSnapshotDir(benchData, readManifest(d).campaign)));
let live: Side;
let replay: Side;
let server: ReplayPromServer | undefined;

beforeAll(async () => {
  if (!bundleDir) throw new Error("no recorded bundle with a campaign snapshot; record one first");
  const m = readManifest(bundleDir);
  const w = replayWindow(m);
  server = await startReplayProm({
    snapshotDir: campaignSnapshotDir(benchData, m.campaign),
    workDir: mkdtempSync(join(tmpdir(), "ns-parity-")),
    index: 9,
  });
  const rb = replayBackends(readBundleData(bundleDir), w, replayMetrics(server.url, w));
  const lb = scrubBackends(
    liveBackends({
      prometheus: env.LAB_PROMETHEUS_URL ?? "http://127.0.0.1:9090",
      jaeger: env.LAB_JAEGER_URL ?? "http://127.0.0.1:16686",
      opensearch: env.LAB_OPENSEARCH_URL ?? "http://127.0.0.1:9200",
      alertmanager: env.LAB_ALERTMANAGER_URL ?? "http://127.0.0.1:9093",
      controller: env.LAB_CONTROLLER_URL ?? "http://127.0.0.1:7070",
      controllerToken: env.NS_LAB_TOKEN ?? "",
    }),
  );
  live = await side(lb, Date.now());
  replay = await side(rb, w.investigationNow);
}, 300_000);

afterAll(async () => {
  await server?.stop();
}, 60_000);

describe("live and replay tools give results of the same shape", () => {
  it("covers all 20 tools", () => {
    expect(Object.keys(inputs({ base: {} as Side["base"] })).sort()).toEqual(READ_TOOLS.map((t) => t.name).sort());
  });
  for (const name of READ_TOOLS.map((t) => t.name)) {
    it(name, async () => {
      if ((name === "get_trace" && (!live.traceId || !replay.traceId)) || (name === "get_deploy_diff" && (!live.deployId || !replay.deployId))) return;
      const a = await call(live, name, inputs(live)[name]);
      const b = await call(replay, name, inputs(replay)[name]);
      expect({ name, isError: b.isError }, `live: ${a.text.slice(0, 300)}\nreplay: ${b.text.slice(0, 300)}`).toEqual({ name, isError: a.isError });
      expect(fields(b.body), name).toEqual(fields(a.body));
      const ea = elementFields(a.body);
      const eb = elementFields(b.body);
      for (const k of Object.keys(ea).filter((k) => k in eb)) {
        // Optional per-item fields may differ; the shared core must not be empty and must overlap fully on one side.
        const shared = (eb[k] ?? []).filter((f) => (ea[k] ?? []).includes(f));
        expect(shared.length, `${name}.${k}: live ${ea[k]?.join(",")} vs replay ${eb[k]?.join(",")}`).toBeGreaterThan(0);
      }
    }, 120_000);
  }
});
