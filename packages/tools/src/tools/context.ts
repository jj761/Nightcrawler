/** Context tools: incident, topology, blast radius, memory, runbooks. */
import { z } from "zod";
import { blastRows, computeTopology, renderBlastRadius, type PrepassSummary } from "@ns/prepass";
import { ANY_ROLE, ToolError, defineTool, type BlastRadius } from "../tool.ts";
import { untrusted } from "../format.ts";
import { component, iso, WindowMin } from "./common.ts";

const MIN = 60_000;

/** The blast-radius view handed to get_blast_radius, from the incident's pre-pass. */
export function blastRadiusFrom(summary: PrepassSummary): BlastRadius {
  return { markdown: renderBlastRadius(summary), rows: blastRows(summary.ranking).map((r) => ({ ...r })) };
}

export const getIncidentContext = defineTool({
  name: "get_incident_context",
  description: "The alerts that opened this incident (name, labels, start time), the current time and the incident id. Start here.",
  input: z.object({}),
  roles: ["lead", "critic"],
  family: "context",
  async execute(_in, ctx) {
    const now = ctx.backends.clock.now();
    const alerts = ctx.incident?.alerts ?? (await ctx.backends.alerts.list(now - 60 * MIN, now)).filter((a) => a.state === "firing");
    return {
      incident_id: ctx.incident?.incidentId ?? ctx.ledger.incidentId,
      now: iso(now),
      alerts: alerts.map((a) => ({
        name: a.name,
        severity: a.severity,
        labels: a.labels,
        starts_at: iso(a.startsAt),
        state: a.state,
        ...(a.summary ? { summary: untrusted(a.summary, 200) } : {}),
      })),
    };
  },
});

export const getTopology = defineTool({
  name: "get_topology",
  description:
    "Service call graph from traces: caller → callee edges with request rate and error ratio over the window, plus known datastore dependencies. Use it to see what depends on what.",
  input: z.object({ window_min: WindowMin(15, 60) }),
  roles: ["lead", "traces", "critic"],
  family: "traces",
  async execute(input, ctx) {
    const now = ctx.backends.clock.now();
    const w = Math.min(input.window_min ?? 15, Math.max(1, Math.floor((now - ctx.backends.visibleFrom()) / MIN)));
    const edges = await computeTopology(ctx.backends.metrics, now, w, ctx.staticEdges ?? []);
    return {
      window_min: w,
      edges: edges.map((e) => ({
        from: e.from,
        to: e.to,
        ...(e.rate !== undefined ? { rate_per_s: Number(e.rate.toFixed(3)), error_ratio: Number((e.errorRatio ?? 0).toFixed(4)) } : { note: "static dependency, no traffic data" }),
      })),
    };
  },
});

export const getBlastRadius = defineTool({
  name: "get_blast_radius",
  description:
    "Components ranked by how far their golden signals (rate, errors, p95 latency, CPU, memory, restarts) deviate from baseline, with the onset time of each deviation. Computed once at the start of the incident.",
  input: z.object({}),
  roles: ["lead", "critic"],
  family: "context",
  execute(_in, ctx) {
    if (!ctx.blastRadius) return Promise.reject(new ToolError("the blast-radius ranking is not available for this incident"));
    return Promise.resolve({ ranking: ctx.blastRadius.rows, table: ctx.blastRadius.markdown });
  },
});

export const searchIncidentMemory = defineTool({
  name: "search_incident_memory",
  description: "Search past incidents similar to a description (symptoms, components). Returns summaries, confirmed root causes and fixes with a similarity score.",
  input: z.object({ query: z.string().min(3).max(300) }),
  roles: ["lead"],
  family: "knowledge",
  async execute(input, ctx) {
    if (!ctx.memory) return { results: [], note: "incident memory is empty" };
    const hits = await ctx.memory.search(input.query, 3);
    return {
      results: hits.map((h) => ({
        incident_id: h.incidentId,
        similarity: Number(h.similarity.toFixed(2)),
        summary: untrusted(h.summary, 300),
        root_cause: untrusted(h.rootCause, 200),
        fix: untrusted(h.fix, 200),
      })),
    };
  },
});

export const readRunbook = defineTool({
  name: "read_runbook",
  description: "The triage runbook for a component: what it does, its dependencies, and generic checks for common failure modes.",
  input: z.object({ component: z.string().min(1).max(60) }),
  roles: ANY_ROLE,
  family: "knowledge",
  execute(input, ctx) {
    const c = component(input.component);
    const text = ctx.runbooks?.get(c);
    if (!text) return Promise.resolve({ component: c, runbook: null, note: "no runbook for this component" });
    return Promise.resolve({ component: c, runbook: text.length > 3200 ? `${text.slice(0, 3200)}… [runbook truncated]` : text });
  },
});
