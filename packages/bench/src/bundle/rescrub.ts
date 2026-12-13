/** Re-apply the current scrub rules to a stored bundle (after a rule is tightened). */
import { scrubAlert, scrubConfig, scrubContainer, scrubDeploy, scrubEvents, scrubLogs, scrubTrace } from "@ns/tools";
import { rewriteBundleData, type BundleData } from "./io.ts";

const keep = <T>(x: T | undefined): x is T => x !== undefined;

export function scrubBundleData(d: BundleData): BundleData {
  return {
    alerts: d.alerts.map(scrubAlert).filter(keep),
    traces: d.traces.map(scrubTrace).filter(keep),
    logs: scrubLogs(d.logs),
    events: scrubEvents(d.events),
    deploys: d.deploys.map(scrubDeploy).filter(keep),
    configs: d.configs.map(scrubConfig).filter(keep),
    containers: d.containers.map(scrubContainer).filter(keep),
    topology: d.topology,
  };
}

/** Returns the data files that changed. */
export function rescrubBundle(dir: string): string[] {
  return rewriteBundleData(dir, scrubBundleData);
}
