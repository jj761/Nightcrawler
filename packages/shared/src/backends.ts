/**
 * Read-only data sources behind the tools and the pre-pass (D-054). Live
 * implementations talk to Prometheus, Jaeger, OpenSearch and the lab
 * controller; replay implementations (M4) read bundles. Consumers always get
 * them through the scrubber, so nothing here is agent-safe by itself.
 * Times are epoch milliseconds.
 */

export interface Clock {
  now(): number;
}

export interface Labels {
  [name: string]: string;
}

export interface InstantSample {
  labels: Labels;
  t: number;
  v: number;
}

export interface Series {
  labels: Labels;
  /** [epoch ms, value], ascending */
  points: Array<[number, number]>;
}

export interface MetricsBackend {
  instant(promql: string, at: number): Promise<InstantSample[]>;
  range(promql: string, start: number, end: number, stepSec: number): Promise<Series[]>;
  metricNames(): Promise<string[]>;
}

export type SpanKind = "server" | "client" | "producer" | "consumer" | "internal";

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  service: string;
  operation: string;
  kind: SpanKind;
  start: number;
  durationMs: number;
  error: boolean;
  statusMessage?: string;
  attributes: Record<string, string | number | boolean>;
}

export interface Trace {
  traceId: string;
  spans: Span[];
}

export interface TraceQuery {
  service: string;
  operation?: string;
  errorsOnly?: boolean;
  minDurationMs?: number;
  start: number;
  end: number;
  limit: number;
}

export interface TracesBackend {
  services(): Promise<string[]>;
  operations(service: string): Promise<string[]>;
  find(q: TraceQuery): Promise<Trace[]>;
  get(traceId: string): Promise<Trace | undefined>;
}

export interface LogRecord {
  t: number;
  service: string;
  level: string;
  body: string;
  attributes: Record<string, string>;
  traceId?: string;
}

export interface LogQuery {
  service?: string;
  /** Minimum severity: debug < info < warn < error < fatal */
  level?: string;
  contains?: string;
  start: number;
  end: number;
  limit: number;
}

export interface LogsBackend {
  /** Newest first, at most `limit`. */
  search(q: LogQuery): Promise<LogRecord[]>;
  /** Oldest first, up to `limit` records, for pattern mining. */
  scan(q: Omit<LogQuery, "contains">): Promise<LogRecord[]>;
}

export interface DockerEvent {
  t: number;
  service: string;
  action: string;
  exitCode?: number;
}

export interface EventsBackend {
  list(start: number, end: number, service?: string): Promise<DockerEvent[]>;
}

export interface Deploy {
  id: string;
  service: string;
  version: string;
  previousVersion: string;
  t: number;
  author: string;
  kind: string;
  message: string;
  diff: string;
  rollbackOf?: string;
}

export interface DeploysBackend {
  list(start: number, end: number, service?: string): Promise<Deploy[]>;
  get(id: string): Promise<Deploy | undefined>;
}

export interface ServiceConfig {
  service: string;
  version: string;
  image: string;
  env: Record<string, string>;
  limits: { cpus?: number; memoryBytes?: number };
}

export interface ConfigsBackend {
  get(service: string): Promise<ServiceConfig | undefined>;
}

export interface ContainerStatus {
  service: string;
  state: string;
  health?: string;
  restarts: number;
  startedAt?: number;
  finishedAt?: number;
  lastExitCode?: number;
  oomKilled?: boolean;
  limits: { cpus?: number; memoryBytes?: number };
}

export interface ContainersBackend {
  list(): Promise<ContainerStatus[]>;
}

export interface AlertRecord {
  name: string;
  severity: string;
  labels: Labels;
  summary?: string;
  startsAt: number;
  endsAt?: number;
  state: "firing" | "resolved";
}

export interface AlertsBackend {
  /** Alerts active at any point in [start, end]. */
  list(start: number, end: number): Promise<AlertRecord[]>;
}

export interface Backends {
  clock: Clock;
  /** Earliest time any tool may see (live: now − 6h; replay: the bundle's visibleFrom). */
  visibleFrom(): number;
  metrics: MetricsBackend;
  traces: TracesBackend;
  logs: LogsBackend;
  events: EventsBackend;
  deploys: DeploysBackend;
  configs: ConfigsBackend;
  containers: ContainersBackend;
  alerts: AlertsBackend;
}
