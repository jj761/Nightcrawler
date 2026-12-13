/**
 * Leakage audit (PLAN §7.1, M4 step 5): every bundle data file plus a sample
 * of tool outputs replayed over the bundle must not contain flag keys, chaos
 * tooling, scenario ids, family names or the scenario's mechanism text.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { mentionsFaultMarker, mentionsFlagKey, mentionsHiddenComponent, mentionsHiddenPath, mentionsLabTooling, type Backends } from "@ns/shared";
import { Ledger, MemorySink, READ_TOOLS, runTool, type ToolContext, type ToolDef } from "@ns/tools";
import { readGroundTruth } from "../scorer/ground-truth.ts";
import { readBundleData, readManifest, type BundleData } from "./io.ts";
import { DATA_FILES } from "./manifest.ts";
import { NO_METRICS, replayBackends, replayWindow } from "../replay/backends.ts";

export interface LeakHit {
  where: string;
  rule: string;
  excerpt: string;
}

const SCENARIO_ID = /\bS-[A-Z]+(?:-[A-Z0-9]+)*-\d{2}\b/;
const STOP = new Set(["the", "a", "an", "of", "to", "in", "on", "and", "or", "is", "are", "for", "with", "by", "its", "it", "at", "from", "as", "so", "that", "which", "be"]);

function words(t: string): string[] {
  return t.toLowerCase().replace(/[^a-z0-9.]+/g, " ").split(" ").filter(Boolean);
}

/** Five-word runs of the mechanism (stop words dropped); any of them in the text is a hit. */
export function mechanismShingles(mechanism: string, n = 5): string[] {
  const w = words(mechanism).filter((x) => !STOP.has(x));
  const out: string[] = [];
  for (let i = 0; i + n <= w.length; i++) out.push(w.slice(i, i + n).join(" "));
  return out;
}

export interface AuditRules {
  families: readonly string[];
  mechanismShingles: readonly string[];
}

/** All leak rules over one text. */
export function findLeaks(text: string, where: string, rules: AuditRules): LeakHit[] {
  const hits: LeakHit[] = [];
  const hit = (rule: string, idx = 0) => hits.push({ where, rule, excerpt: text.slice(Math.max(0, idx - 40), idx + 80).replace(/\s+/g, " ") });
  if (mentionsFlagKey(text)) hit("flag key");
  if (mentionsLabTooling(text)) hit("lab tooling", text.search(/nightshift|netshoot/i));
  if (mentionsHiddenComponent(text)) hit("hidden component");
  if (mentionsHiddenPath(text)) hit("hidden path");
  if (mentionsFaultMarker(text)) hit("fault marker");
  const sid = SCENARIO_ID.exec(text);
  if (sid) hit("scenario id", sid.index);
  for (const f of rules.families) {
    const i = text.indexOf(f);
    if (i >= 0) hit(`family ${f}`, i);
  }
  if (rules.mechanismShingles.length) {
    const flat = ` ${words(text).filter((x) => !STOP.has(x)).join(" ")} `;
    const s = rules.mechanismShingles.find((m) => flat.includes(` ${m} `));
    if (s) hit(`mechanism "${s}"`);
  }
  return hits;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Pools {
  services: string[];
  traceIds: string[];
  deployIds: string[];
  operations: string[];
  words: string[];
}

function pools(d: BundleData): Pools {
  const services = [...new Set([...d.containers.map((c) => c.service), ...d.topology.flatMap((e) => [e.from, e.to])])].sort();
  const bodyWords = [...new Set(d.logs.slice(0, 2000).flatMap((l) => l.body.split(/\W+/).filter((w) => w.length >= 5)))].slice(0, 200);
  return {
    services: services.length ? services : ["frontend"],
    traceIds: d.traces.map((t) => t.traceId).slice(0, 500),
    deployIds: d.deploys.map((x) => x.id),
    operations: [...new Set(d.traces.flatMap((t) => t.spans.map((s) => s.operation)))].slice(0, 200),
    words: bodyWords.length ? bodyWords : ["error"],
  };
}

type Json = Record<string, unknown>;

/** A plausible input for a tool, from its JSON schema and the bundle's ids. */
export function sampleInput(tool: ToolDef, p: Pools, rnd: () => number): Json {
  const pick = <T>(a: readonly T[], fallback: T): T => (a.length ? (a[Math.floor(rnd() * a.length)] as T) : fallback);
  const schema = z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" }) as Json;
  const fill = (name: string, s: Json): unknown => {
    if (Array.isArray(s.enum)) return pick(s.enum as unknown[], undefined);
    const type = s.type;
    if (type === "boolean") return rnd() < 0.5;
    if (type === "integer" || type === "number") {
      const lo = typeof s.minimum === "number" ? s.minimum : 1;
      const hi = typeof s.maximum === "number" ? s.maximum : lo + 30;
      return Math.round(lo + rnd() * (hi - lo));
    }
    if (type === "array") return [fill(name.replace(/s$/, ""), (s.items as Json | undefined) ?? { type: "string" })];
    if (type === "object") return {};
    const n = name.toLowerCase();
    if (n.includes("trace")) return pick(p.traceIds, "0000000000000000");
    if (n.includes("deploy")) return pick(p.deployIds, "D-NONE");
    if (n.includes("service") || n.includes("component") || n === "from" || n === "to" || n === "target") return pick(p.services, "frontend");
    if (n.includes("operation")) return pick(p.operations, "GET");
    if (n.includes("promql") || n === "query") {
      const svc = pick(p.services, "frontend");
      return pick(
        [
          `sum(rate(traces_span_metrics_calls_total{service_name="${svc}"}[5m]))`,
          `max(ns_container_cpu_ratio{service="${svc}"})`,
          `sum by (client, server) (rate(traces_service_graph_request_failed_total[5m]))`,
        ],
        "up",
      );
    }
    if (n.includes("metric")) return pick(["traces_span_metrics_calls_total", "ns_container_cpu_ratio", "ns_container_memory_bytes"], "up");
    if (n === "start" || n === "since" || n === "from_time") return pick(["now-30m", "now-15m", "now-5m"], "now-15m");
    if (n === "end" || n === "until" || n === "at" || n === "time") return "now";
    if (n.includes("text") || n.includes("contains") || n.includes("pattern") || n.includes("search")) return pick(p.words, "error");
    return pick(p.words, "x");
  };
  const props = (schema.properties ?? {}) as Record<string, Json>;
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const out: Json = {};
  for (const [k, s] of Object.entries(props)) if (required.has(k) || rnd() < 0.5) out[k] = fill(k, s);
  return out;
}

export interface AuditResult {
  bundle: string;
  hits: LeakHit[];
  toolCalls: number;
  toolErrors: number;
}

/**
 * Audit one bundle. `metrics` defaults to none, in which case metric tools
 * return errors (still audited).
 */
export async function auditBundle(dir: string, opts: { families: readonly string[]; samples?: number; metrics?: Backends["metrics"] }): Promise<AuditResult> {
  const manifest = readManifest(dir);
  const gt = readGroundTruth(dir);
  const rules: AuditRules = { families: opts.families, mechanismShingles: mechanismShingles(gt.mechanism) };
  const hits: LeakHit[] = [];
  for (const f of DATA_FILES) hits.push(...findLeaks(readFileSync(join(dir, f), "utf8"), f, rules));
  hits.push(...findLeaks(JSON.stringify({ ...manifest, checksums: undefined, scenarioId: undefined, bundleId: undefined }), "manifest (tool-visible part)", { families: [], mechanismShingles: [] }).filter((h) => h.rule !== "scenario id"));

  const data = readBundleData(dir);
  const b = replayBackends(data, replayWindow(manifest), opts.metrics ?? NO_METRICS);
  const p = pools(data);
  const rnd = mulberry32(manifest.scenarioId.split("").reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7));
  const n = opts.samples ?? 200;
  const ledger = new Ledger("AUDIT", new MemorySink());
  let errors = 0;
  for (let i = 0; i < n; i++) {
    const tool = READ_TOOLS[i % READ_TOOLS.length];
    if (!tool) continue;
    const ctx: ToolContext = { backends: b, ledger, role: tool.roles[0] as ToolContext["role"] };
    const input = sampleInput(tool, p, rnd);
    const [id] = ledger.reserve(1);
    const r = await runTool(tool, input, ctx, id ?? `E${i}`);
    if (r.isError) errors++;
    hits.push(...findLeaks(r.content, `${tool.name} ${JSON.stringify(input)}`, rules));
  }
  return { bundle: manifest.bundleId, hits, toolCalls: n, toolErrors: errors };
}
