/** The 20 read tools (PLAN §8.3). Action and submit tools are defined with the agents (M6). */
import type { Role, ToolDef } from "../tool.ts";
import { getBlastRadius, getIncidentContext, getTopology, readRunbook, searchIncidentMemory } from "./context.ts";
import { containerResources, goldenSignals, listMetrics, promQuery, promQueryRange } from "./metrics.ts";
import { findTraces, getTrace, latencyBreakdown } from "./traces.ts";
import { logPatterns, searchLogs } from "./logs.ts";
import { getConfig, getDeployDiff, listDeploys } from "./changes.ts";
import { containerStatus, dockerEvents } from "./infra.ts";

export const READ_TOOLS: readonly ToolDef[] = [
  getIncidentContext,
  getTopology,
  getBlastRadius,
  searchIncidentMemory,
  readRunbook,
  promQuery,
  promQueryRange,
  listMetrics,
  goldenSignals,
  findTraces,
  getTrace,
  latencyBreakdown,
  searchLogs,
  logPatterns,
  listDeploys,
  getDeployDiff,
  getConfig,
  containerStatus,
  containerResources,
  dockerEvents,
] as readonly ToolDef[];

export function toolByName(name: string): ToolDef | undefined {
  return READ_TOOLS.find((t) => t.name === name);
}

/** The read tools a role may use. */
export function toolsForRole(role: Role): ToolDef[] {
  return READ_TOOLS.filter((t) => t.roles.includes(role));
}

export { TimeText, WindowMin, ComponentName, parseTime, resolveRange, lastMinutes, component, optionalComponent } from "./common.ts";
export { blastRadiusFrom } from "./context.ts";
