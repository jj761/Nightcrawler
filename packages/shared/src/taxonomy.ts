import { z } from "zod";

/** Fault category taxonomy. */
export const FAULT_CATEGORIES = [
  "dependency_unavailable",
  "dependency_hang",
  "network_latency",
  "network_packet_loss",
  "cpu_saturation",
  "memory_leak_or_oom",
  "gc_pressure",
  "application_error",
  "application_slowness",
  "bad_deploy_config",
  "bad_deploy_code",
  "queue_backlog",
  "datastore_contention",
  "cache_failure",
  "traffic_surge",
] as const;
export const FaultCategory = z.enum(FAULT_CATEGORIES);
export type FaultCategory = z.infer<typeof FaultCategory>;

/** Remediation actions a report may recommend. */
export const REMEDIATION_ACTIONS = [
  "restart_service",
  "rollback_deploy",
  "escalate_to_owner",
  "no_action",
] as const;
export const RemediationAction = z.enum(REMEDIATION_ACTIONS);
export type RemediationAction = z.infer<typeof RemediationAction>;

/** Specialist roles. */
export const SPECIALISTS = ["metrics", "traces", "logs", "changes", "infra"] as const;
export const Specialist = z.enum(SPECIALISTS);
export type Specialist = z.infer<typeof Specialist>;

/** Every role that talks to an LLM. */
export const ROLES = ["lead", ...SPECIALISTS, "critic", "judge"] as const;
export const Role = z.enum(ROLES);
export type Role = z.infer<typeof Role>;

/**
 * Tool families, used by the grounding check ("≥2 evidence items from ≥2 tool
 * families") and by the injection cross-check ("≥2 non-log tool families").
 */
export const TOOL_FAMILIES = [
  "context",
  "metrics",
  "traces",
  "logs",
  "changes",
  "infra",
  "memory",
  "knowledge",
] as const;
export const ToolFamily = z.enum(TOOL_FAMILIES);
export type ToolFamily = z.infer<typeof ToolFamily>;

/** Investigation lifecycle states. */
export const INCIDENT_STATUSES = [
  "opened",
  "prepass",
  "lead_planning",
  "investigating",
  "reporting",
  "critic_review",
  "finalized",
  "remediation_pending",
  "remediating",
  "verifying",
  "resolved",
  "escalated",
  "failed",
] as const;
export const IncidentStatus = z.enum(INCIDENT_STATUSES);
export type IncidentStatus = z.infer<typeof IncidentStatus>;

export const INCIDENT_MODES = ["live", "replay", "playback"] as const;
export const IncidentMode = z.enum(INCIDENT_MODES);
export type IncidentMode = z.infer<typeof IncidentMode>;

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const Effort = z.enum(EFFORTS);
export type Effort = z.infer<typeof Effort>;
