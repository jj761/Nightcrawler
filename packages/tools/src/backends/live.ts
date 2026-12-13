/**
 * Live backends (PLAN §7.2): Prometheus HTTP API, Jaeger v2 query API,
 * OpenSearch, Alertmanager and the lab controller. Raw data: always wrap
 * with `scrubBackends` before handing it to tools or the pre-pass.
 */
import type {
  AlertRecord,
  Backends,
  ContainerStatus,
  Deploy,
  DockerEvent,
  InstantSample,
  LogRecord,
  LogQuery,
  Series,
  ServiceConfig,
  Span,
  SpanKind,
  Trace,
  TraceQuery,
} from "@ns/shared";

export interface LiveEndpoints {
  prometheus: string;
  /** Jaeger origin; the query API lives under /jaeger/ui/api (LAB_FACTS). */
  jaeger: string;
  opensearch: string;
  alertmanager: string;
  controller: string;
  controllerToken: string;
  /** Live look-back window (PLAN §7.2: 6 hours). */
  lookbackMs?: number;
  timeoutMs?: number;
}

const LEVEL_RANK: Record<string, number> = { trace: 0, debug: 1, info: 2, information: 2, warn: 3, warning: 3, error: 4, fatal: 5, critical: 5 };

async function getJson<T>(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 15_000) });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`${res.status} from ${new URL(url).pathname}: ${body}`);
  }
  return (await res.json()) as T;
}

// ---------- Prometheus ----------

interface PromResponse<T> {
  status: string;
  data: T;
  error?: string;
}
type PromVector = { resultType: string; result: Array<{ metric: Record<string, string>; value?: [number, string]; values?: Array<[number, string]> }> };

function promNumber(s: string): number {
  return s === "NaN" ? NaN : s === "+Inf" ? Infinity : s === "-Inf" ? -Infinity : Number(s);
}

async function prom<T>(base: string, path: string, params: Record<string, string>, timeoutMs?: number): Promise<T> {
  const body = new URLSearchParams(params);
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(timeoutMs ?? 20_000),
  });
  const json = (await res.json().catch(() => ({ status: "error", error: `HTTP ${res.status}` }))) as PromResponse<T>;
  if (json.status !== "success") throw new Error(`PromQL error: ${(json.error ?? `HTTP ${res.status}`).slice(0, 300)}`);
  return json.data;
}

// ---------- Jaeger ----------

interface JaegerSpan {
  traceID: string;
  spanID: string;
  operationName: string;
  references?: Array<{ refType: string; spanID: string }>;
  startTime: number;
  duration: number;
  tags?: Array<{ key: string; value: unknown }>;
  processID: string;
}
interface JaegerTrace {
  traceID: string;
  spans: JaegerSpan[];
  processes: Record<string, { serviceName: string }>;
}

/** Text of a scalar JSON value; objects and missing values give "". */
function scalarText(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" || typeof v === "bigint" ? String(v) : "";
}

const KINDS: Record<string, SpanKind> = { server: "server", client: "client", producer: "producer", consumer: "consumer", internal: "internal" };

export function fromJaeger(t: JaegerTrace): Trace {
  const spans: Span[] = t.spans.map((s) => {
    const tags = new Map((s.tags ?? []).map((x) => [x.key, x.value]));
    const attributes: Span["attributes"] = {};
    for (const [k, v] of tags) {
      if (k === "span.kind" || k === "error" || k.startsWith("otel.") || k === "internal.span.format") continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") attributes[k] = v;
    }
    const parent = s.references?.find((r) => r.refType === "CHILD_OF")?.spanID;
    const status = scalarText(tags.get("otel.status_code"));
    const span: Span = {
      traceId: s.traceID,
      spanId: s.spanID,
      service: t.processes[s.processID]?.serviceName ?? "unknown",
      operation: s.operationName,
      kind: KINDS[scalarText(tags.get("span.kind"))] ?? "internal",
      start: s.startTime / 1000,
      durationMs: s.duration / 1000,
      error: tags.get("error") === true || tags.get("error") === "true" || status === "ERROR",
      attributes,
    };
    if (parent) span.parentSpanId = parent;
    const msg = tags.get("otel.status_description");
    if (typeof msg === "string" && msg) span.statusMessage = msg;
    return span;
  });
  return { traceId: t.traceID, spans };
}

// ---------- OpenSearch ----------

/** Candidate field names of the collector's OpenSearch exporter (checked live, D-056). */
const SERVICE_FIELDS = ["resource.service.name", "resource.attributes.service.name", "resource.attributes.service@name"];

type Doc = Record<string, unknown>;

/**
 * Read a dotted path where any suffix may be a flat key: the exporter writes
 * `resource: {"service.name": …}`, other setups nest it.
 */
function dig(doc: unknown, path: string): unknown {
  if (!doc || typeof doc !== "object") return undefined;
  const o = doc as Doc;
  if (path in o) return o[path];
  const parts = path.split(".");
  for (let k = 1; k < parts.length; k++) {
    const head = parts.slice(0, k).join(".");
    if (head in o) {
      const v = dig(o[head], parts.slice(k).join("."));
      if (v !== undefined) return v;
    }
  }
  return undefined;
}

function firstString(doc: Doc, paths: string[]): string | undefined {
  for (const p of paths) {
    const v = dig(doc, p);
    if (typeof v === "string" && v) return v;
  }
  return undefined;
}

function flatten(obj: unknown, prefix: string, out: Record<string, string>): void {
  if (obj === null || obj === undefined) return;
  if (typeof obj !== "object") {
    out[prefix] = scalarText(obj);
    return;
  }
  for (const [k, v] of Object.entries(obj as Doc)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
}

export function fromOpenSearch(doc: Doc): LogRecord {
  const t = Date.parse(scalarText(dig(doc, "@timestamp") ?? dig(doc, "observedTimestamp") ?? dig(doc, "time")));
  const body = dig(doc, "body");
  const attributes: Record<string, string> = {};
  flatten(dig(doc, "attributes") ?? dig(doc, "log.attributes"), "", attributes);
  const rec: LogRecord = {
    t: Number.isNaN(t) ? 0 : t,
    service: firstString(doc, SERVICE_FIELDS) ?? "unknown",
    level: (firstString(doc, ["severity.text", "severityText", "severity_text"]) ?? "info").toLowerCase(),
    body: typeof body === "string" ? body : JSON.stringify(body ?? ""),
    attributes,
  };
  const trace = firstString(doc, ["traceId", "trace_id", "traceID"]);
  if (trace) rec.traceId = trace;
  return rec;
}

function logQueryBody(q: Omit<LogQuery, "limit"> & { contains?: string }, size: number, sort: "asc" | "desc") {
  const must: unknown[] = [{ range: { "@timestamp": { gte: new Date(q.start).toISOString(), lte: new Date(q.end).toISOString() } } }];
  if (q.service) must.push({ bool: { should: SERVICE_FIELDS.flatMap((f) => [{ term: { [f]: q.service } }, { term: { [`${f}.keyword`]: q.service } }]), minimum_should_match: 1 } });
  if (q.contains) must.push({ match_phrase: { body: q.contains } });
  return { size, sort: [{ "@timestamp": sort }], query: { bool: { must } } };
}

function levelOk(level: string, min?: string): boolean {
  if (!min) return true;
  return (LEVEL_RANK[level] ?? 2) >= (LEVEL_RANK[min] ?? 0);
}

// ---------- the backend set ----------

export function liveBackends(ep: LiveEndpoints): Backends {
  const lookback = ep.lookbackMs ?? 6 * 3_600_000;
  const jaeger = `${ep.jaeger.replace(/\/$/, "")}/jaeger/ui/api`;
  const ctl = (path: string) =>
    getJson<unknown>(`${ep.controller.replace(/\/$/, "")}${path}`, { headers: { "x-ns-lab-token": ep.controllerToken }, timeoutMs: ep.timeoutMs ?? 15_000 });
  const qs = (o: Record<string, string | number | undefined>) =>
    new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]): [string, string] => [k, String(v)])).toString();
  const os = async (body: unknown, size: number): Promise<LogRecord[]> => {
    const res = await getJson<{ hits: { hits: Array<{ _source: Doc }> } }>(`${ep.opensearch.replace(/\/$/, "")}/otel-logs-*/_search?ignore_unavailable=true`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      timeoutMs: ep.timeoutMs ?? 20_000,
    });
    return res.hits.hits.slice(0, size).map((h) => fromOpenSearch(h._source));
  };

  return {
    clock: { now: () => Date.now() },
    visibleFrom: () => Date.now() - lookback,
    metrics: {
      async instant(q, at): Promise<InstantSample[]> {
        const d = await prom<PromVector>(ep.prometheus, "/api/v1/query", { query: q, time: String(at / 1000) }, ep.timeoutMs);
        if (d.resultType === "scalar") {
          const v = (d.result as unknown as [number, string]) ?? [at / 1000, "NaN"];
          return [{ labels: {}, t: v[0] * 1000, v: promNumber(v[1]) }];
        }
        return d.result.map((r) => ({ labels: r.metric, t: (r.value?.[0] ?? at / 1000) * 1000, v: promNumber(r.value?.[1] ?? "NaN") }));
      },
      async range(q, start, end, stepSec): Promise<Series[]> {
        const d = await prom<PromVector>(ep.prometheus, "/api/v1/query_range", { query: q, start: String(start / 1000), end: String(end / 1000), step: String(stepSec) }, ep.timeoutMs);
        return d.result.map((r) => ({ labels: r.metric, points: (r.values ?? []).map(([t, v]) => [t * 1000, promNumber(v)] as [number, number]) }));
      },
      async metricNames() {
        // The label-values endpoint only takes GET.
        const r = await getJson<PromResponse<string[]>>(`${ep.prometheus}/api/v1/label/__name__/values`, { timeoutMs: ep.timeoutMs ?? 20_000 });
        return r.data;
      },
    },
    traces: {
      async services() {
        return (await getJson<{ data: string[] | null }>(`${jaeger}/services`)).data ?? [];
      },
      async operations(service) {
        return (await getJson<{ data: string[] | null }>(`${jaeger}/services/${encodeURIComponent(service)}/operations`)).data ?? [];
      },
      async find(q: TraceQuery) {
        const params = qs({
          service: q.service,
          operation: q.operation,
          start: Math.floor(q.start * 1000),
          end: Math.ceil(q.end * 1000),
          limit: q.limit,
          minDuration: q.minDurationMs !== undefined ? `${Math.round(q.minDurationMs)}ms` : undefined,
          tags: q.errorsOnly ? JSON.stringify({ error: "true" }) : undefined,
        });
        const res = await getJson<{ data: JaegerTrace[] | null }>(`${jaeger}/traces?${params}`, { timeoutMs: 30_000 });
        return (res.data ?? []).map(fromJaeger).slice(0, q.limit);
      },
      async get(id) {
        try {
          const res = await getJson<{ data: JaegerTrace[] | null }>(`${jaeger}/traces/${encodeURIComponent(id)}`);
          const t = res.data?.[0];
          return t ? fromJaeger(t) : undefined;
        } catch (e) {
          if (String(e).startsWith("Error: 404")) return undefined;
          throw e;
        }
      },
    },
    logs: {
      async search(q) {
        // Fetch extra so the level filter (applied here: field names vary) still fills the page.
        const got = await os(logQueryBody(q, q.level ? Math.min(q.limit * 10, 500) : q.limit, "desc"), 500);
        return got.filter((r) => levelOk(r.level, q.level)).slice(0, q.limit);
      },
      async scan(q) {
        const got = await os(logQueryBody(q, Math.min(q.limit, 10_000), "asc"), q.limit);
        return got.filter((r) => levelOk(r.level, q.level));
      },
    },
    events: {
      async list(start, end, service): Promise<DockerEvent[]> {
        const r = (await ctl(`/events?${qs({ from: new Date(start).toISOString(), to: new Date(end).toISOString(), service })}`)) as {
          events: Array<{ at: string; service: string; action: string; exitCode?: number }>;
        };
        return r.events.map((e) => ({ t: Date.parse(e.at), service: e.service, action: e.action, ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}) }));
      },
    },
    deploys: {
      async list(start, end, service): Promise<Deploy[]> {
        const r = (await ctl(`/deploys?${qs({ from: new Date(start).toISOString(), to: new Date(end).toISOString(), service })}`)) as { deploys: ControllerDeploy[] };
        return r.deploys.map(toDeploy);
      },
      async get(id) {
        try {
          return toDeploy((await ctl(`/deploys/${encodeURIComponent(id)}`)) as ControllerDeploy);
        } catch (e) {
          if (String(e).startsWith("Error: 404")) return undefined;
          throw e;
        }
      },
    },
    configs: {
      async get(service): Promise<ServiceConfig | undefined> {
        try {
          return (await ctl(`/config/${encodeURIComponent(service)}`)) as ServiceConfig;
        } catch (e) {
          if (String(e).startsWith("Error: 404")) return undefined;
          throw e;
        }
      },
    },
    containers: {
      async list(): Promise<ContainerStatus[]> {
        const r = (await ctl("/containers")) as {
          containers: Array<Omit<ContainerStatus, "startedAt" | "finishedAt"> & { startedAt?: string; finishedAt?: string }>;
        };
        return r.containers.map(({ startedAt, finishedAt, ...c }) => ({
          ...c,
          ...(startedAt ? { startedAt: Date.parse(startedAt) } : {}),
          ...(finishedAt ? { finishedAt: Date.parse(finishedAt) } : {}),
        }));
      },
    },
    alerts: {
      async list(start, end): Promise<AlertRecord[]> {
        const r = await getJson<Array<{ labels: Record<string, string>; annotations?: Record<string, string>; startsAt: string; endsAt: string; status: { state: string } }>>(
          `${ep.alertmanager.replace(/\/$/, "")}/api/v2/alerts?active=true&silenced=false&inhibited=false`,
        );
        return r
          .map((a) => {
            const rec: AlertRecord = {
              name: a.labels.alertname ?? "?",
              severity: a.labels.severity ?? "?",
              labels: a.labels,
              startsAt: Date.parse(a.startsAt),
              state: "firing",
            };
            if (a.annotations?.summary) rec.summary = a.annotations.summary;
            return rec;
          })
          .filter((a) => a.startsAt <= end && a.startsAt >= start - 24 * 3_600_000);
      },
    },
  };
}

interface ControllerDeploy {
  id: string;
  service: string;
  version: string;
  previousVersionRef: string;
  at: string;
  author: string;
  kind: string;
  message: string;
  diff: string;
  rollbackOf?: string;
}

function toDeploy(d: ControllerDeploy): Deploy {
  return {
    id: d.id,
    service: d.service,
    version: d.version,
    previousVersion: d.previousVersionRef,
    t: Date.parse(d.at),
    author: d.author,
    kind: d.kind,
    message: d.message,
    diff: d.diff,
    ...(d.rollbackOf ? { rollbackOf: d.rollbackOf } : {}),
  };
}
