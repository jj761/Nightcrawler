CREATE TABLE "alerts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"incident_id" text,
	"fingerprint" text NOT NULL,
	"name" text NOT NULL,
	"status" text NOT NULL,
	"labels" jsonb NOT NULL,
	"annotations" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone,
	"severity" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alerts_status_check" CHECK ("alerts"."status" in ('firing', 'resolved'))
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"decision" text NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bench_results" (
	"run_id" text NOT NULL,
	"scenario_id" text NOT NULL,
	"run_index" integer NOT NULL,
	"incident_id" text,
	"metrics" jsonb NOT NULL,
	CONSTRAINT "bench_results_run_id_scenario_id_run_index_pk" PRIMARY KEY("run_id","scenario_id","run_index")
);
--> statement-breakpoint
CREATE TABLE "bench_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"config" text NOT NULL,
	"split" text NOT NULL,
	"git_sha" text NOT NULL,
	"models" jsonb NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"approved_cost" numeric(10, 2),
	"actual_cost" numeric(10, 4) DEFAULT '0' NOT NULL,
	"status" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "boards" (
	"incident_id" text NOT NULL,
	"version" integer NOT NULL,
	"board" jsonb NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "boards_incident_id_version_pk" PRIMARY KEY("incident_id","version")
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"incident_id" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "findings" (
	"id" text PRIMARY KEY NOT NULL,
	"incident_id" text NOT NULL,
	"round" integer NOT NULL,
	"specialist" text NOT NULL,
	"finding" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "incident_memory" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"summary" text NOT NULL,
	"root_component" text NOT NULL,
	"root_category" text NOT NULL,
	"mechanism" text NOT NULL,
	"remediation" text NOT NULL,
	"alert_names" text[] DEFAULT '{}'::text[] NOT NULL,
	"text_embedding" vector(384) NOT NULL,
	"fingerprint" vector(64) NOT NULL,
	"source" text NOT NULL,
	CONSTRAINT "incident_memory_source_check" CHECK ("incident_memory"."source" in ('human_confirmed', 'bench_dev'))
);
--> statement-breakpoint
CREATE TABLE "incidents" (
	"id" text PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"bundle_id" text,
	"config" text NOT NULL,
	"status" text NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finalized_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"alert_names" text[] DEFAULT '{}'::text[] NOT NULL,
	"root_component" text,
	"root_category" text,
	"confidence" real,
	"grounding_ok" boolean,
	"budget_exhausted" boolean DEFAULT false NOT NULL,
	"cost_usd" numeric(10, 4) DEFAULT '0' NOT NULL,
	"ttd_sec" integer,
	CONSTRAINT "incidents_mode_check" CHECK ("incidents"."mode" in ('live', 'replay', 'playback'))
);
--> statement-breakpoint
CREATE TABLE "labels" (
	"id" text PRIMARY KEY NOT NULL,
	"incident_id" text NOT NULL,
	"labeler" text NOT NULL,
	"explanation_quality" integer NOT NULL,
	"notes" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "labels_quality_check" CHECK ("labels"."explanation_quality" between 1 and 5)
);
--> statement-breakpoint
CREATE TABLE "ledger" (
	"incident_id" text NOT NULL,
	"eid" text NOT NULL,
	"tool" text NOT NULL,
	"role" text NOT NULL,
	"input" jsonb NOT NULL,
	"result_compact" jsonb NOT NULL,
	"digest" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"duration_ms" integer NOT NULL,
	CONSTRAINT "ledger_incident_id_eid_pk" PRIMARY KEY("incident_id","eid")
);
--> statement-breakpoint
CREATE TABLE "llm_calls" (
	"id" text PRIMARY KEY NOT NULL,
	"incident_id" text,
	"role" text NOT NULL,
	"model" text NOT NULL,
	"served_by" text NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"cache_read" integer NOT NULL,
	"cache_write" integer NOT NULL,
	"cost_usd" numeric(10, 5) NOT NULL,
	"latency_ms" integer NOT NULL,
	"stop_reason" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"incident_id" text NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"rationale" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"reason" text,
	"executed_at" timestamp with time zone,
	"verify_result" jsonb
);
--> statement-breakpoint
CREATE TABLE "reports" (
	"incident_id" text PRIMARY KEY NOT NULL,
	"report" jsonb NOT NULL,
	"review" jsonb,
	"valid" boolean NOT NULL,
	"validation_errors" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bench_results" ADD CONSTRAINT "bench_results_run_id_bench_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."bench_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bench_results" ADD CONSTRAINT "bench_results_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "boards" ADD CONSTRAINT "boards_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "labels" ADD CONSTRAINT "labels_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger" ADD CONSTRAINT "ledger_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alerts_incident_idx" ON "alerts" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "alerts_fingerprint_idx" ON "alerts" USING btree ("fingerprint","starts_at");--> statement-breakpoint
CREATE INDEX "audit_log_at_idx" ON "audit_log" USING btree ("at");--> statement-breakpoint
CREATE INDEX "events_incident_idx" ON "events" USING btree ("incident_id","id");--> statement-breakpoint
CREATE INDEX "findings_incident_idx" ON "findings" USING btree ("incident_id","round");--> statement-breakpoint
CREATE INDEX "incidents_opened_at_idx" ON "incidents" USING btree ("opened_at");--> statement-breakpoint
CREATE INDEX "incidents_status_idx" ON "incidents" USING btree ("status");--> statement-breakpoint
CREATE INDEX "llm_calls_incident_idx" ON "llm_calls" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "proposals_incident_idx" ON "proposals" USING btree ("incident_id");