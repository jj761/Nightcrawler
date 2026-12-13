/**
 * The scrubber (PLAN §6.6): removes anything that would reveal the injected
 * fault. `scrubBackends` wraps any backend set (live or replay) so every
 * consumer, tools and pre-pass alike, only ever sees scrubbed data. The
 * recorder (M4) applies the same functions when it writes a bundle.
 */
import {
  HIDDEN_SERVICES,
  isFlagAttribute,
  isHiddenEnvKey,
  isHiddenMetricName,
  mentionsFaultMarker,
  mentionsFlagKey,
  mentionsHiddenComponent,
  mentionsHiddenPath,
  mentionsLabTooling,
  type AlertRecord,
  type Backends,
  type ContainerStatus,
  type Deploy,
  type DockerEvent,
  type Labels,
  type LogRecord,
  type ServiceConfig,
  type Series,
  type InstantSample,
  type Span,
  type Trace,
} from "@ns/shared";

/** Docker actions the agent may see (allowlist). */
export const VISIBLE_DOCKER_ACTIONS: ReadonlySet<string> = new Set(["die", "start", "restart", "oom", "health_status"]);

const SERVICE_LABELS = ["service_name", "service", "job", "container_name", "container.name", "group", "exported_job", "client", "server"];

function isHiddenService(name: string | undefined): boolean {
  return name !== undefined && HIDDEN_SERVICES.has(name);
}

function isHiddenText(text: string): boolean {
  return mentionsFlagKey(text) || mentionsLabTooling(text) || mentionsHiddenComponent(text) || mentionsFaultMarker(text);
}

// ---------- metrics ----------

/** A series is hidden when it comes from a hidden service or names a flag or lab tooling in any label. */
export function isHiddenSeries(labels: Labels): boolean {
  if (labels.__name__ && isHiddenMetricName(labels.__name__)) return true;
  for (const k of SERVICE_LABELS) if (isHiddenService(labels[k])) return true;
  for (const [k, v] of Object.entries(labels)) {
    if (isFlagAttribute(k) || /nightshift/i.test(k)) return true;
    if (isHiddenText(v)) return true;
  }
  return false;
}

export function scrubInstant(samples: InstantSample[]): InstantSample[] {
  return samples.filter((s) => !isHiddenSeries(s.labels));
}

export function scrubSeries(series: Series[]): Series[] {
  return series.filter((s) => !isHiddenSeries(s.labels));
}

export function scrubMetricNames(names: string[]): string[] {
  return names.filter((n) => !isHiddenMetricName(n));
}

/** Queries that name hidden metrics, services or flags are refused outright. */
export function hiddenQueryReason(promql: string): string | undefined {
  if (isHiddenText(promql)) return "the query refers to data that is not available";
  for (const m of promql.matchAll(/[a-zA-Z_:][a-zA-Z0-9_:]*/g)) {
    if (isHiddenMetricName(m[0])) return `metric ${m[0]} is not available`;
  }
  for (const s of HIDDEN_SERVICES) if (new RegExp(`["'\`]${s}["'\`]`).test(promql)) return `service ${s} is not available`;
  return undefined;
}

// ---------- traces ----------

function scrubAttributes(attrs: Span["attributes"]): Span["attributes"] {
  const out: Span["attributes"] = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (isFlagAttribute(k) || /nightshift/i.test(k)) continue;
    if (typeof v === "string" && (isHiddenText(v) || mentionsHiddenPath(v))) continue;
    out[k] = v;
  }
  return out;
}

function isHiddenSpan(s: Span): boolean {
  return isHiddenService(s.service) || isHiddenText(s.operation) || mentionsHiddenPath(s.operation);
}

/**
 * Drop hidden spans and re-parent their children onto the nearest visible
 * ancestor. Returns undefined when nothing of the trace is left.
 */
export function scrubTrace(t: Trace): Trace | undefined {
  const byId = new Map(t.spans.map((s) => [s.spanId, s]));
  // A request routed to hidden tooling (e.g. /loadgen/, /flagservice/) is dropped whole.
  if (t.spans.some((s) => !isHiddenService(s.service) && mentionsHiddenPath(s.operation + " " + String(s.attributes["url.path"] ?? s.attributes["http.target"] ?? "")))) {
    return undefined;
  }
  const visibleParent = (id: string | undefined): string | undefined => {
    let cur = id;
    for (let i = 0; cur && i < 1000; i++) {
      const p = byId.get(cur);
      if (!p) return undefined;
      if (!isHiddenSpan(p)) return p.spanId;
      cur = p.parentSpanId;
    }
    return undefined;
  };
  const spans: Span[] = [];
  for (const s of t.spans) {
    if (isHiddenSpan(s)) continue;
    const parent = visibleParent(s.parentSpanId);
    const copy: Span = { ...s, attributes: scrubAttributes(s.attributes) };
    if (parent) copy.parentSpanId = parent;
    else delete copy.parentSpanId;
    if (copy.statusMessage && isHiddenText(copy.statusMessage)) delete copy.statusMessage;
    spans.push(copy);
  }
  return spans.length ? { traceId: t.traceId, spans } : undefined;
}

// ---------- logs ----------

export function isHiddenLog(r: LogRecord): boolean {
  if (isHiddenService(r.service)) return true;
  const text = r.body + " " + Object.entries(r.attributes).map(([k, v]) => `${k}=${v}`).join(" ");
  return isHiddenText(text) || mentionsHiddenPath(text) || Object.keys(r.attributes).some(isFlagAttribute);
}

export function scrubLogs(records: LogRecord[]): LogRecord[] {
  return records.filter((r) => !isHiddenLog(r));
}

// ---------- events, deploys, configs, containers, alerts ----------

export function scrubEvents(events: DockerEvent[]): DockerEvent[] {
  return events
    .filter((e) => !isHiddenService(e.service) && VISIBLE_DOCKER_ACTIONS.has(e.action))
    .map((e) => {
      const out: DockerEvent = { t: e.t, service: e.service, action: e.action };
      if (e.action === "die" && e.exitCode !== undefined) out.exitCode = e.exitCode;
      return out;
    });
}

export function scrubDeploy(d: Deploy): Deploy | undefined {
  if (isHiddenService(d.service)) return undefined;
  const diff = d.diff
    .split("\n")
    .filter((l) => !isHiddenText(l) && !mentionsHiddenPath(l))
    .filter((l) => {
      // Same key rules as scrubConfig, so diff context lines can't show what the config view hides.
      const m = /^[+\- ]\s*([A-Za-z_][A-Za-z0-9_]*)=/.exec(l);
      return !m || (!isHiddenEnvKey(m[1] as string) && !isHiddenText(m[1] as string));
    })
    .join("\n");
  return { ...d, diff };
}

export function scrubConfig(c: ServiceConfig): ServiceConfig | undefined {
  if (isHiddenService(c.service)) return undefined;
  const env: Record<string, string> = {};
  // Keys too: OPAMP_SERVER_* or LOCUST_WEB_PORT name hidden components (found by the M4 audit).
  for (const [k, v] of Object.entries(c.env)) if (!isHiddenEnvKey(k) && !isHiddenText(k) && !isHiddenText(v) && !mentionsHiddenPath(v)) env[k] = v;
  return { ...c, env };
}

export function scrubContainer(c: ContainerStatus): ContainerStatus | undefined {
  if (isHiddenService(c.service)) return undefined;
  return { ...c, state: c.state === "paused" ? "running" : c.state };
}

export function scrubAlert(a: AlertRecord): AlertRecord | undefined {
  const labels: Labels = {};
  for (const [k, v] of Object.entries(a.labels)) if (!/nightshift/i.test(k) && !isHiddenText(v)) labels[k] = v;
  const out: AlertRecord = { ...a, labels };
  if (a.summary && isHiddenText(a.summary)) delete out.summary;
  return out;
}

// ---------- wrapper ----------

/** Wrap a backend set so every read is scrubbed. */
export function scrubBackends(b: Backends): Backends {
  return {
    clock: b.clock,
    visibleFrom: () => b.visibleFrom(),
    metrics: {
      instant: async (q, at) => scrubInstant(await b.metrics.instant(q, at)),
      range: async (q, s, e, step) => scrubSeries(await b.metrics.range(q, s, e, step)),
      metricNames: async () => scrubMetricNames(await b.metrics.metricNames()),
    },
    traces: {
      services: async () => (await b.traces.services()).filter((s) => !isHiddenService(s)),
      operations: async (svc) => (isHiddenService(svc) ? [] : (await b.traces.operations(svc)).filter((o) => !isHiddenText(o) && !mentionsHiddenPath(o))),
      find: async (q) => {
        if (isHiddenService(q.service)) return [];
        return (await b.traces.find(q)).map(scrubTrace).filter((t): t is Trace => t !== undefined);
      },
      get: async (id) => {
        const t = await b.traces.get(id);
        return t ? scrubTrace(t) : undefined;
      },
    },
    logs: {
      search: async (q) => (q.service && isHiddenService(q.service) ? [] : scrubLogs(await b.logs.search(q))),
      scan: async (q) => (q.service && isHiddenService(q.service) ? [] : scrubLogs(await b.logs.scan(q))),
    },
    events: { list: async (s, e, svc) => scrubEvents(await b.events.list(s, e, svc)) },
    deploys: {
      list: async (s, e, svc) => (await b.deploys.list(s, e, svc)).map(scrubDeploy).filter((d): d is Deploy => d !== undefined),
      get: async (id) => {
        const d = await b.deploys.get(id);
        return d ? scrubDeploy(d) : undefined;
      },
    },
    configs: {
      get: async (svc) => {
        if (isHiddenService(svc)) return undefined;
        const c = await b.configs.get(svc);
        return c ? scrubConfig(c) : undefined;
      },
    },
    containers: {
      list: async () => (await b.containers.list()).map(scrubContainer).filter((c): c is ContainerStatus => c !== undefined),
    },
    alerts: {
      list: async (s, e) => (await b.alerts.list(s, e)).map(scrubAlert).filter((a): a is AlertRecord => a !== undefined),
    },
  };
}
