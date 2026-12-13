/**
 * Bundle layout (PLAN §7.1):
 *
 *   bench-data/bundles/<scenarioId>__<campaign>/
 *     manifest.json      ids, times, campaign, checksums (never shown to tools)
 *     ground_truth.json  copy of scenario.groundTruth (read only by the scorer)
 *     alerts.json traces.jsonl logs.jsonl docker_events.jsonl deploys.json
 *     configs.json containers.json topology.json
 *
 * Everything except the manifest and ground truth is already scrubbed and is
 * what replay tools read.
 */
import { z } from "zod";

export const BUNDLE_SCHEMA_VERSION = 1;

/** Data files (scrubbed, tool-visible), in a fixed order. */
export const DATA_FILES = [
  "alerts.json",
  "traces.jsonl",
  "logs.jsonl",
  "docker_events.jsonl",
  "deploys.json",
  "configs.json",
  "containers.json",
  "topology.json",
] as const;
export type DataFile = (typeof DATA_FILES)[number];

export const MANIFEST_FILE = "manifest.json";
export const GROUND_TRUTH_FILE = "ground_truth.json";

const Iso = z.iso.datetime({ offset: true });

export const BundleManifest = z.object({
  schemaVersion: z.literal(BUNDLE_SCHEMA_VERSION),
  bundleId: z.string(),
  scenarioId: z.string(),
  split: z.enum(["dev", "test"]),
  campaign: z.string(),
  demo: z.object({ tag: z.string(), sha: z.string() }),
  recordedAt: Iso,
  times: z.object({
    visibleFrom: Iso,
    /** analysis only: never exposed to tools */
    injectedAt: Iso,
    alertFiredAt: Iso,
    investigationNow: Iso,
    /** analysis only: never exposed to tools */
    revertedAt: Iso.optional(),
  }),
  firstAlert: z.object({ alertname: z.string(), service: z.string().optional() }),
  /** The campaign's Prometheus snapshot, relative to bench-data/campaigns/<campaign>/. */
  prom: z.object({ snapshotDir: z.string() }),
  counts: z.record(z.string(), z.number().int().nonnegative()),
  /** sha256 of every data file and of ground_truth.json */
  checksums: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)),
});
export type BundleManifest = z.infer<typeof BundleManifest>;

export function bundleId(scenarioId: string, campaign: string): string {
  return `${scenarioId}__${campaign}`;
}
