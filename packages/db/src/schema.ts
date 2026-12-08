/**
 * Nightshift's own database. Postgres 16 + pgvector, port 5433.
 * Every table is defined up front because the shapes are already specified;
 * later milestones only add code that reads and writes them.
 */
import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  vector,
} from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const now = (name: string) => ts(name).notNull().defaultNow();

export const incidents = pgTable(
  "incidents",
  {
    id: text("id").primaryKey(),
    mode: text("mode").notNull(),
    bundleId: text("bundle_id"),
    config: text("config").notNull(),
    status: text("status").notNull(),
    openedAt: now("opened_at"),
    finalizedAt: ts("finalized_at"),
    resolvedAt: ts("resolved_at"),
    alertNames: text("alert_names")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    rootComponent: text("root_component"),
    rootCategory: text("root_category"),
    confidence: real("confidence"),
    groundingOk: boolean("grounding_ok"),
    budgetExhausted: boolean("budget_exhausted").notNull().default(false),
    costUsd: numeric("cost_usd", { precision: 10, scale: 4 }).notNull().default("0"),
    ttdSec: integer("ttd_sec"),
  },
  (t) => [
    check("incidents_mode_check", sql`${t.mode} in ('live', 'replay', 'playback')`),
    index("incidents_opened_at_idx").on(t.openedAt),
    index("incidents_status_idx").on(t.status),
  ],
);

/**
 * Alerts received on the webhook. `incident_id` is null for alerts stored while
 * no incident is open (e.g. `warn` alerts, or any alert while recording).
 */
export const alerts = pgTable(
  "alerts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    incidentId: text("incident_id").references(() => incidents.id),
    fingerprint: text("fingerprint").notNull(),
    name: text("name").notNull(),
    status: text("status").notNull(),
    labels: jsonb("labels").notNull().$type<Record<string, string>>(),
    annotations: jsonb("annotations").notNull().$type<Record<string, string>>().default({}),
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at"),
    severity: text("severity").notNull(),
    receivedAt: now("received_at"),
  },
  (t) => [
    check("alerts_status_check", sql`${t.status} in ('firing', 'resolved')`),
    index("alerts_incident_idx").on(t.incidentId),
    // Alertmanager re-sends the same alert (group_interval, repeat_interval);
    // one row per (alert, firing/resolved) keeps the webhook idempotent.
    uniqueIndex("alerts_fingerprint_starts_status_uq").on(t.fingerprint, t.startsAt, t.status),
  ],
);

/** SSE source and playback log. */
export const events = pgTable(
  "events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    incidentId: text("incident_id")
      .notNull()
      .references(() => incidents.id),
    at: now("at"),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
  },
  (t) => [index("events_incident_idx").on(t.incidentId, t.id)],
);

/** Evidence ledger: one row per tool call, ids E1, E2, … per incident. */
export const ledger = pgTable(
  "ledger",
  {
    incidentId: text("incident_id")
      .notNull()
      .references(() => incidents.id),
    eid: text("eid").notNull(),
    tool: text("tool").notNull(),
    role: text("role").notNull(),
    input: jsonb("input").notNull(),
    resultCompact: jsonb("result_compact").notNull(),
    digest: text("digest").notNull(),
    at: now("at"),
    durationMs: integer("duration_ms").notNull(),
  },
  (t) => [primaryKey({ columns: [t.incidentId, t.eid] })],
);

/** Versioned hypothesis boards. */
export const boards = pgTable(
  "boards",
  {
    incidentId: text("incident_id")
      .notNull()
      .references(() => incidents.id),
    version: integer("version").notNull(),
    board: jsonb("board").notNull(),
    at: now("at"),
  },
  (t) => [primaryKey({ columns: [t.incidentId, t.version] })],
);

export const findings = pgTable(
  "findings",
  {
    id: text("id").primaryKey(),
    incidentId: text("incident_id")
      .notNull()
      .references(() => incidents.id),
    round: integer("round").notNull(),
    specialist: text("specialist").notNull(),
    finding: jsonb("finding").notNull(),
  },
  (t) => [index("findings_incident_idx").on(t.incidentId, t.round)],
);

export const reports = pgTable("reports", {
  incidentId: text("incident_id")
    .primaryKey()
    .references(() => incidents.id),
  report: jsonb("report").notNull(),
  review: jsonb("review"),
  valid: boolean("valid").notNull(),
  validationErrors: jsonb("validation_errors").notNull().$type<string[]>().default([]),
});

export const proposals = pgTable(
  "proposals",
  {
    id: text("id").primaryKey(),
    incidentId: text("incident_id")
      .notNull()
      .references(() => incidents.id),
    action: text("action").notNull(),
    target: text("target").notNull(),
    rationale: text("rationale").notNull(),
    status: text("status").notNull(),
    createdAt: now("created_at"),
    decidedBy: text("decided_by"),
    decidedAt: ts("decided_at"),
    reason: text("reason"),
    executedAt: ts("executed_at"),
    verifyResult: jsonb("verify_result"),
  },
  (t) => [index("proposals_incident_idx").on(t.incidentId)],
);

/** Append-only. Database triggers (migration 0002) reject UPDATE and DELETE. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    at: now("at"),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    target: text("target").notNull(),
    decision: text("decision").notNull(),
    details: jsonb("details").notNull().default({}),
  },
  (t) => [index("audit_log_at_idx").on(t.at)],
);

export const llmCalls = pgTable(
  "llm_calls",
  {
    id: text("id").primaryKey(),
    incidentId: text("incident_id").references(() => incidents.id),
    role: text("role").notNull(),
    model: text("model").notNull(),
    servedBy: text("served_by").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    cacheRead: integer("cache_read").notNull(),
    cacheWrite: integer("cache_write").notNull(),
    costUsd: numeric("cost_usd", { precision: 10, scale: 5 }).notNull(),
    latencyMs: integer("latency_ms").notNull(),
    stopReason: text("stop_reason"),
    at: now("at"),
  },
  (t) => [index("llm_calls_incident_idx").on(t.incidentId)],
);

export const incidentMemory = pgTable(
  "incident_memory",
  {
    id: text("id").primaryKey(),
    createdAt: now("created_at"),
    summary: text("summary").notNull(),
    rootComponent: text("root_component").notNull(),
    rootCategory: text("root_category").notNull(),
    mechanism: text("mechanism").notNull(),
    remediation: text("remediation").notNull(),
    alertNames: text("alert_names")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    textEmbedding: vector("text_embedding", { dimensions: 384 }).notNull(),
    fingerprint: vector("fingerprint", { dimensions: 64 }).notNull(),
    source: text("source").notNull(),
  },
  (t) => [
    check("incident_memory_source_check", sql`${t.source} in ('human_confirmed', 'bench_dev')`),
  ],
);

export const benchRuns = pgTable("bench_runs", {
  id: text("id").primaryKey(),
  config: text("config").notNull(),
  split: text("split").notNull(),
  gitSha: text("git_sha").notNull(),
  models: jsonb("models").notNull(),
  startedAt: now("started_at"),
  finishedAt: ts("finished_at"),
  approvedCost: numeric("approved_cost", { precision: 10, scale: 2 }),
  actualCost: numeric("actual_cost", { precision: 10, scale: 4 }).notNull().default("0"),
  status: text("status").notNull(),
});

export const benchResults = pgTable(
  "bench_results",
  {
    runId: text("run_id")
      .notNull()
      .references(() => benchRuns.id),
    scenarioId: text("scenario_id").notNull(),
    runIndex: integer("run_index").notNull(),
    incidentId: text("incident_id").references(() => incidents.id),
    metrics: jsonb("metrics").notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.scenarioId, t.runIndex] })],
);

export const labels = pgTable(
  "labels",
  {
    id: text("id").primaryKey(),
    incidentId: text("incident_id")
      .notNull()
      .references(() => incidents.id),
    labeler: text("labeler").notNull(),
    explanationQuality: integer("explanation_quality").notNull(),
    notes: text("notes"),
    at: now("at"),
  },
  (t) => [check("labels_quality_check", sql`${t.explanationQuality} between 1 and 5`)],
);
